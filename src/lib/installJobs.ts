import { create } from 'zustand'

import {
  agentCliVersion,
  findWslCli,
  killPty,
  listenPtyData,
  listenPtyExit,
  refreshCliLauncher,
  spawnPty,
} from './tauri'
import {
  INSTALL_SHELL_ENV,
  installArgv,
  installCommandLine,
  type InstallMethod,
  installMethodsFor,
  needsNodeToolchain,
  nodeInstallMethods,
} from './agentInstall'
import { resolveAgentCliCommand } from './agentProviders'
import { probeInstallToolchain } from './tauri'
import type { AgentType } from './types'
import { wslTargetFor } from './wsl'
import { useProjectsStore } from '../stores/projectsStore'

export type InstallJobStatus = 'running' | 'success' | 'failed'
/** What the run is for; an update or a removal of an agent is not its install. */
export type InstallJobScope = 'install' | 'update' | 'uninstall'

/**
 * Set only when a run finished with the installer reporting success and the resolver still
 * finding a binary, but the version at that binary never moved — the installer likely updated a
 * different install of the same CLI than the one PATH resolves to. Holds that binary's path so
 * the caller can name it.
 */
export type InstallShadowConflict = { path: string }

/**
 * One installer run. Jobs live outside any component, so a run keeps going when the window that
 * started it closes, and every screen that cares about the same agent reads the same job.
 */
export type InstallJob = {
  /** The app-wide lock this run holds: the agent, or `node-toolchain` for Node itself. */
  key: string
  agent: AgentType
  scope: InstallJobScope
  method: InstallMethod
  status: InstallJobStatus
  log: string
  startedAt: number
  endedAt: number | null
  shadowConflict: InstallShadowConflict | null
}

export type EssentialsStep = 'pending' | 'running' | 'done' | 'failed'

type InstallJobsState = {
  /** Newest first. One job per key: a new run of the same key replaces the old one. */
  jobs: InstallJob[]
  /** The queue that installs the essential agents one after the other. */
  essentials: { running: boolean; steps: Partial<Record<AgentType, EssentialsStep>> }
}

export const useInstallJobs = create<InstallJobsState>(() => ({
  jobs: [],
  essentials: { running: false, steps: {} },
}))

const MAX_LOG_CHARS = 12_000
/**
 * A native script that only edits PATH may never hand its shell back, so waiting for the PTY to
 * exit is not enough to notice it finished: the resolver is asked on this interval while it runs.
 * Package managers are left to exit on their own — their files land before they are done, and
 * killing one then (an MSI mid-install) can roll the whole install back.
 */
const VERIFY_POLL_MS = 1_500
/** An installer that neither ends nor produces its CLI in this long is reported as failed. */
export const INSTALL_TIMEOUT_MS = 10 * 60_000
/**
 * A package manager whose CLI is already there and that has printed nothing for this long is done,
 * whether or not its shell reported the exit. Long enough that a quiet step in the middle of an
 * install (an MSI, a postinstall script) is not mistaken for the end.
 */
export const INSTALL_QUIET_MS = 20_000
/**
 * A run whose check already passed before it started (a re-install) has nothing to poll for, so
 * only a long silence can stand in for an exit that never comes.
 */
export const REINSTALL_QUIET_MS = 60_000

export function trimInstallLog(value: string): string {
  return value.length > MAX_LOG_CHARS ? value.slice(value.length - MAX_LOG_CHARS) : value
}

/*
 * Package managers serialize badly: two `npm -g` runs fight over the same global directory, and
 * WinGet refuses to run twice at once. Only one agent operation is allowed at a time, app-wide.
 */
let busyKey: string | null = null
const busyListeners = new Set<() => void>()

function setBusy(key: string | null): void {
  busyKey = key
  for (const listener of busyListeners) listener()
}

export function installBusyKey(): string | null {
  return busyKey
}

export function subscribeInstallBusy(onChange: () => void): () => void {
  busyListeners.add(onChange)
  return () => busyListeners.delete(onChange)
}

/** Takes the app-wide package-manager lock, or returns false when another run already holds it. */
export function acquireAgentOperation(key: string): boolean {
  if (busyKey !== null) return false
  setBusy(key)
  return true
}

export function releaseAgentOperation(key: string): void {
  if (busyKey === key) setBusy(null)
}

/** What a running job holds besides its state: its PTY, listeners and timers. */
type Runtime = { token: number; ptyId: string | null; cleanup: Array<() => void>; settled: boolean }
const runtimes = new Map<string, Runtime>()
let nextToken = 0

function patchJob(key: string, patch: Partial<InstallJob> | ((job: InstallJob) => InstallJob)) {
  useInstallJobs.setState((state) => ({
    jobs: state.jobs.map((job) =>
      job.key !== key ? job : typeof patch === 'function' ? patch(job) : { ...job, ...patch },
    ),
  }))
}

function teardown(key: string): void {
  const runtime = runtimes.get(key)
  if (runtime) {
    runtimes.delete(key)
    runtime.cleanup.forEach((stop) => stop())
    if (runtime.ptyId) void killPty(runtime.ptyId).catch(() => undefined)
  }
  // Never leave the app-wide lock held by a run that is gone.
  if (busyKey === key) setBusy(null)
}

export function installJob(key: string): InstallJob | undefined {
  return useInstallJobs.getState().jobs.find((job) => job.key === key)
}

/** Stops a running job and forgets it; a finished one is just forgotten. */
export function cancelInstallJob(key: string): void {
  teardown(key)
  useInstallJobs.setState((state) => ({ jobs: state.jobs.filter((job) => job.key !== key) }))
}

export function clearFinishedInstallJobs(): void {
  useInstallJobs.setState((state) => ({
    jobs: state.jobs.filter((job) => job.status === 'running'),
  }))
}

export type InstallTarget = {
  /** A folder inside a WSL distro installs into that distro instead of on Windows. */
  cwd?: string | null
}

/**
 * Runs one installer in the background and resolves when the run has started (or could not). The
 * outcome lands on the job. Does nothing while another run holds the app-wide lock.
 */
export async function startInstallJob(
  agent: AgentType,
  key: string,
  method: InstallMethod,
  scope: InstallJobScope = 'install',
  target?: InstallTarget,
): Promise<void> {
  if (busyKey !== null) return
  teardown(key)
  const runtime: Runtime = { token: ++nextToken, ptyId: null, cleanup: [], settled: false }
  runtimes.set(key, runtime)
  const stale = () => runtimes.get(key) !== runtime
  const job: InstallJob = {
    key,
    agent,
    scope,
    method,
    status: 'running',
    log: '',
    startedAt: Date.now(),
    endedAt: null,
    shadowConflict: null,
  }
  useInstallJobs.setState((state) => ({
    jobs: [job, ...state.jobs.filter((other) => other.key !== key)],
  }))
  setBusy(key)

  const appendLog = (text: string) =>
    patchJob(key, (current) => ({ ...current, log: trimInstallLog(current.log + text) }))

  /** First outcome wins: the shell exiting and the resolver noticing race each other. */
  const settle = (outcome: 'success' | 'failed') => {
    if (stale() || runtime.settled) return
    runtime.settled = true
    teardown(key)
    patchJob(key, { status: outcome, endedAt: Date.now() })
  }

  const targetCwd = target?.cwd ?? null
  const wslTarget = wslTargetFor(
    targetCwd,
    useProjectsStore.getState().preferences.enabledFeatures.wsl,
  )
  const command = method.verifyCommand ?? resolveAgentCliCommand(agent)
  // Only meaningful for an update of something already on PATH — a fresh install has
  // nothing to compare against, and verifyAbsent (uninstall) checks absence, not a version.
  // The version probe runs on Windows, so it says nothing about a CLI inside a distro.
  const beforeVersion =
    !wslTarget && command && !method.verifyAbsent ? await agentCliVersion(command) : null
  if (stale()) return

  /**
   * Whether the machine now shows what this run was supposed to produce. The environment is
   * re-read every time: an installer that adds itself to PATH only reaches processes started
   * after it, so the app would otherwise keep answering from the PATH it booted with.
   */
  const verify = async (): Promise<boolean> => {
    if (!command) return false
    const found = await (
      wslTarget ? findWslCli(wslTarget.distro, command, true) : refreshCliLauncher(command)
    ).catch(() => null)
    if (method.verifyAbsent) return !found
    if (!found) return false
    if (!beforeVersion) return true
    // An update only counts once the version at that path actually moves.
    const afterVersion = await agentCliVersion(command).catch(() => null)
    return Boolean(afterVersion && afterVersion !== beforeVersion)
  }

  // Polling can only tell this run's effect apart from the state the machine was already in
  // when the two differ. When the check passes before the installer even starts — a
  // re-install, or a CLI whose version cannot be read — only the shell exiting settles it.
  const alreadySatisfied = await verify()
  if (stale()) return

  const ptyId = `agent-install:${key}:${Date.now()}`
  // Inside a distro a plain command runs as the PTY process itself, so its exit code is the
  // installer's own.
  const argv = wslTarget ? installArgv(method.command) : null
  try {
    const spawned = await spawnPty({
      cols: 100,
      rows: 24,
      id: ptyId,
      ...(wslTarget
        ? { cwd: targetCwd ?? undefined, command: argv?.program, extraArgs: argv?.args }
        : // The shell runs the line and ends with it, so `pty://exit` is the honest signal that
          // the run is over. Typing the line into an interactive shell left the session open
          // when the installer finished, and the install sat on "installing" forever.
          { commandLine: installCommandLine(method.command), env: INSTALL_SHELL_ENV }),
    })
    if (stale()) {
      void killPty(spawned.id).catch(() => undefined)
      return
    }
    runtime.ptyId = spawned.id

    // Checked after each await: a cancel meanwhile already ran teardown(), which never sees a
    // listener that registers later.
    const keep = (stop: () => void): boolean => {
      if (stale()) {
        stop()
        return false
      }
      runtime.cleanup.push(stop)
      return true
    }

    let lastOutputAt = Date.now()
    const stopData = await listenPtyData(spawned.id, (chunk) => {
      if (stale()) return
      lastOutputAt = Date.now()
      appendLog(chunk)
    })
    if (!keep(stopData)) return
    const stopExit = await listenPtyExit(spawned.id, (payload) => {
      if (stale()) return
      runtime.ptyId = null
      if (runtime.settled) return
      // The exit code is the installer's own: either it is the PTY process, or the shell line
      // ends with the installer command's exit status. A non-zero code means the installer
      // itself reported failure (network error, permission denied, ...) — trust it
      // instead of falling through to the resolver, which would still find the
      // previous binary on PATH and misreport the run as a success.
      if (payload.code !== 0 || !command) {
        settle('failed')
        return
      }
      // A zero exit code still doesn't confirm the binary landed somewhere we
      // can launch it from, so ask the resolver.
      void verify()
        .then(async (worked) => {
          if (stale() || runtime.settled) return
          if (worked) {
            settle('success')
            return
          }
          // The installer exited clean and a binary is still there, but its version never
          // moved: the run likely reached a different install of this CLI than the one PATH
          // resolves to — a shadowing copy the update never touched. Name it for the caller.
          const found = beforeVersion ? await refreshCliLauncher(command).catch(() => null) : null
          if (stale()) return
          if (found) patchJob(key, { shadowConflict: { path: found } })
          settle('failed')
        })
        .catch(() => settle('failed'))
    })
    if (!keep(stopExit)) return

    // Nothing may wait forever: an installer blocked by an antivirus, a prompt nobody sees
    // or a dead network ends here with a message, and the person can try another method.
    const timeout = window.setTimeout(() => {
      if (stale() || runtime.settled) return
      appendLog('\n[athena] No result after 10 minutes; the installer was stopped.')
      settle('failed')
    }, INSTALL_TIMEOUT_MS)
    runtime.cleanup.push(() => window.clearTimeout(timeout))

    // The shell exiting is only one of the ways a run can end — see VERIFY_POLL_MS. A native
    // script is done as soon as its CLI shows up; a package manager only once it has also gone
    // quiet; a re-install, which has nothing to wait for, after a long silence.
    const poll = window.setInterval(() => {
      const quietFor = Date.now() - lastOutputAt
      if (alreadySatisfied) {
        if (quietFor < REINSTALL_QUIET_MS) return
      } else if (method.id !== 'native' && quietFor < INSTALL_QUIET_MS) return
      void verify().then((worked) => {
        if (worked) settle('success')
      })
    }, VERIFY_POLL_MS)
    runtime.cleanup.push(() => window.clearInterval(poll))
  } catch (error) {
    if (stale()) return
    appendLog(`\n${String(error)}`)
    settle('failed')
  }
}

/** Resolves with how a job ended; false when it was cancelled or never started. */
function waitForJob(key: string): Promise<boolean> {
  return new Promise((resolve) => {
    const check = () => {
      const job = installJob(key)
      if (job?.status === 'running') return false
      resolve(job?.status === 'success')
      return true
    }
    if (check()) return
    const stop = useInstallJobs.subscribe(() => {
      if (check()) stop()
    })
  })
}

let essentialsRun = 0

function setEssentials(patch: Partial<InstallJobsState['essentials']>): void {
  useInstallJobs.setState((state) => ({ essentials: { ...state.essentials, ...patch } }))
}

function setEssentialsStep(agent: AgentType, step: EssentialsStep): void {
  useInstallJobs.setState((state) => ({
    essentials: { ...state.essentials, steps: { ...state.essentials.steps, [agent]: step } },
  }))
}

/**
 * Installs the given agents one after the other, each with the first method that works on this
 * machine and the next one when it fails. Node is installed first when an agent needs npm and
 * there is none. Runs in the background: closing the screen that started it does not stop it.
 */
export async function startEssentialsInstall(agents: AgentType[]): Promise<void> {
  if (useInstallJobs.getState().essentials.running || agents.length === 0) return
  const run = ++essentialsRun
  const cancelled = () => essentialsRun !== run
  setEssentials({
    running: true,
    steps: Object.fromEntries(agents.map((agent) => [agent, 'pending'])),
  })
  for (const agent of agents) {
    if (cancelled()) return
    setEssentialsStep(agent, 'running')
    let toolchain = await probeInstallToolchain().catch(() => null)
    if (cancelled()) return
    if (needsNodeToolchain(agent, toolchain)) {
      const nodeMethod = nodeInstallMethods(toolchain)[0]
      if (nodeMethod) {
        await startInstallJob(agent, 'node-toolchain', nodeMethod)
        await waitForJob('node-toolchain')
        if (cancelled()) return
        toolchain = await probeInstallToolchain().catch(() => null)
      }
    }
    let ok = false
    for (const method of installMethodsFor(agent, toolchain)) {
      if (cancelled()) return
      await startInstallJob(agent, agent, method)
      ok = await waitForJob(agent)
      if (ok) break
    }
    if (cancelled()) return
    setEssentialsStep(agent, ok ? 'done' : 'failed')
  }
  setEssentials({ running: false })
}

/** Stops the essentials queue and the installer it is running. */
export function stopEssentialsInstall(): void {
  essentialsRun += 1
  const { steps } = useInstallJobs.getState().essentials
  const current = (Object.keys(steps) as AgentType[]).find((agent) => steps[agent] === 'running')
  if (current) {
    cancelInstallJob(current)
    cancelInstallJob('node-toolchain')
  }
  setEssentials({
    running: false,
    steps: Object.fromEntries(
      Object.entries(steps).filter(([, step]) => step === 'done' || step === 'failed'),
    ),
  })
}

/** Test-only: drops every job, the queue and the lock. */
export function resetInstallJobsForTest(): void {
  for (const key of [...runtimes.keys()]) teardown(key)
  essentialsRun += 1
  setBusy(null)
  useInstallJobs.setState({ jobs: [], essentials: { running: false, steps: {} } })
}
