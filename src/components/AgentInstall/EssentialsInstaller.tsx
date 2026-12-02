import { Check, Download, LoaderCircle, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { useAgentInstall } from '../../hooks/useAgentInstall'
import {
  ESSENTIAL_AGENTS,
  type InstallMethod,
  installMethodsFor,
  needsNodeToolchain,
  nodeInstallMethods,
  stripInstallLogAnsi,
} from '../../lib/agentInstall'
import { useT } from '../../lib/i18n'
import { probeInstallToolchain } from '../../lib/tauri'
import type { AgentType } from '../../lib/types'
import styles from './agentActions.module.css'
import { InstallProgress } from './InstallProgress'

type StepState = 'pending' | 'running' | 'done' | 'failed'
type Job = {
  key: string
  agent: AgentType
  lockKey: string
  method: InstallMethod
  startedAt: number
  finish: (ok: boolean) => void
}

/** Runs one installer and reports how it ended; mounted for the length of that run only. */
function Runner({ job, onLog }: { job: Job; onLog: (line: string) => void }) {
  const { status, log, install } = useAgentInstall(job.agent, job.lockKey)
  const started = useRef(false)
  useEffect(() => {
    if (started.current) return
    started.current = true
    void install(job.method)
  }, [install, job.method])
  useEffect(() => {
    const lines = stripInstallLogAnsi(log).trim().split('\n')
    onLog(lines[lines.length - 1]?.slice(0, 120) ?? '')
  }, [log, onLog])
  useEffect(() => {
    if (status === 'success') job.finish(true)
    else if (status === 'failed') job.finish(false)
  }, [status, job])
  return null
}

/**
 * Installs the essential agents that are missing (Claude, Codex, Antigravity, Kimi), one after the
 * other, each with the first method that works on this machine and the next one when it fails.
 * Node is installed first when an agent needs npm and there is none. The agents cannot ship inside
 * Athena's own installer (most are not redistributable), so this is the one-click equivalent.
 */
export function EssentialsInstaller({
  missing,
  labels,
  autoStart,
  onInstalled,
}: {
  /** Essential agents not found on this machine. */
  missing: AgentType[]
  labels: Partial<Record<AgentType, string>>
  /** Start by itself the first time there is something to install. */
  autoStart: boolean
  onInstalled: (agent: AgentType) => void
}) {
  const t = useT()
  const [steps, setSteps] = useState<Partial<Record<AgentType, StepState>>>({})
  const [job, setJob] = useState<Job | null>(null)
  const [line, setLine] = useState('')
  const [running, setRunning] = useState(false)
  const cancelled = useRef(false)
  const autoStarted = useRef(false)

  useEffect(
    () => () => {
      cancelled.current = true
    },
    [],
  )

  const runOne = (agent: AgentType, lockKey: string, method: InstallMethod) =>
    new Promise<boolean>((resolve) => {
      setJob({
        key: `${lockKey}:${method.id}:${Date.now()}`,
        agent,
        lockKey,
        method,
        startedAt: Date.now(),
        finish: (ok) => {
          setJob(null)
          resolve(ok)
        },
      })
    })

  const start = async (agents: AgentType[]) => {
    if (running || agents.length === 0) return
    cancelled.current = false
    setRunning(true)
    setSteps(Object.fromEntries(agents.map((agent) => [agent, 'pending'])))
    for (const agent of agents) {
      if (cancelled.current) break
      setSteps((current) => ({ ...current, [agent]: 'running' }))
      let toolchain = await probeInstallToolchain().catch(() => null)
      if (needsNodeToolchain(agent, toolchain)) {
        const nodeMethod = nodeInstallMethods(toolchain)[0]
        if (nodeMethod) {
          await runOne(agent, 'node-toolchain', nodeMethod)
          toolchain = await probeInstallToolchain().catch(() => null)
        }
      }
      let ok = false
      for (const method of installMethodsFor(agent, toolchain)) {
        if (cancelled.current) break
        ok = await runOne(agent, agent, method)
        if (ok) break
      }
      if (cancelled.current) break
      setSteps((current) => ({ ...current, [agent]: ok ? 'done' : 'failed' }))
      if (ok) onInstalled(agent)
    }
    setRunning(false)
    setLine('')
  }

  useEffect(() => {
    if (!autoStart || autoStarted.current || missing.length === 0) return
    autoStarted.current = true
    void start(missing)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart, missing.length])

  const shown = ESSENTIAL_AGENTS.filter((agent) => steps[agent] || missing.includes(agent))
  if (shown.length === 0) return null
  const failed = shown.filter((agent) => steps[agent] === 'failed')

  return (
    <div className={styles.essentials} role="status">
      <div className={styles.essentialsHead}>
        <span className={styles.essentialsTitle}>
          {running ? t('agentInstall.essentialsRunning') : t('agentInstall.essentialsTitle')}
        </span>
        {running ? (
          <button
            type="button"
            className={styles.installBtn}
            onClick={() => {
              cancelled.current = true
              job?.finish(false)
              setRunning(false)
            }}
          >
            {t('agentInstall.essentialsStop')}
          </button>
        ) : (
          <button
            type="button"
            className={styles.installBtn}
            onClick={() => void start(failed.length ? failed : missing)}
            disabled={missing.length === 0}
          >
            <Download size={13} />
            {failed.length
              ? t('agentInstall.essentialsRetry')
              : t('agentInstall.essentialsInstall')}
          </button>
        )}
      </div>
      <ul className={styles.essentialsList}>
        {shown.map((agent) => {
          const state = steps[agent] ?? 'pending'
          return (
            <li key={agent} className={styles.essentialsItem} data-state={state}>
              {state === 'running' ? (
                <LoaderCircle size={12} className={styles.essentialsSpin} />
              ) : state === 'done' ? (
                <Check size={12} />
              ) : state === 'failed' ? (
                <X size={12} />
              ) : (
                <span className={styles.essentialsDot} />
              )}
              {labels[agent] ?? agent}
            </li>
          )
        })}
      </ul>
      {running && job ? <InstallProgress startedAt={job.startedAt} /> : null}
      {running && line ? <p className={styles.essentialsLine}>{line}</p> : null}
      {!running && failed.length ? (
        <p className={styles.essentialsLine}>{t('agentInstall.essentialsFailed')}</p>
      ) : null}
      {job ? <Runner key={job.key} job={job} onLog={setLine} /> : null}
    </div>
  )
}
