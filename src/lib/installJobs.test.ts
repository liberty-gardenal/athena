import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { InstallMethod } from './agentInstall'

const tauri = vi.hoisted(() => ({
  agentCliVersion: vi.fn(),
  findWslCli: vi.fn(),
  killPty: vi.fn(),
  listenPtyData: vi.fn(),
  listenPtyExit: vi.fn(),
  probeInstallToolchain: vi.fn(),
  refreshCliLauncher: vi.fn(),
  spawnPty: vi.fn(),
}))

vi.mock('./tauri', () => tauri)

import {
  cancelInstallJob,
  installBusyKey,
  installJob,
  resetInstallJobsForTest,
  startEssentialsInstall,
  startInstallJob,
  stopEssentialsInstall,
  useInstallJobs,
} from './installJobs'

const NPM: InstallMethod = { id: 'npm', command: 'npm install -g @openai/codex', requires: 'npm' }
const TOOLCHAIN = {
  node: '22.0.0',
  npm: true,
  winget: false,
  scoop: false,
  choco: false,
  bun: false,
  pnpm: false,
}

let exits: Record<string, (payload: { code: number | null }) => void>

beforeEach(() => {
  exits = {}
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
  tauri.agentCliVersion.mockResolvedValue(null)
  tauri.refreshCliLauncher.mockResolvedValue(null)
  tauri.probeInstallToolchain.mockResolvedValue(TOOLCHAIN)
  tauri.spawnPty.mockImplementation(async ({ id }: { id: string }) => ({ id }))
  tauri.listenPtyData.mockResolvedValue(() => undefined)
  tauri.listenPtyExit.mockImplementation(async (id: string, callback: (typeof exits)[string]) => {
    exits[id.split(':')[1]] = callback
    return () => undefined
  })
  tauri.killPty.mockResolvedValue(undefined)
})

afterEach(() => {
  resetInstallJobsForTest()
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('install jobs', () => {
  it('keeps a job and its result with no screen attached', async () => {
    await startInstallJob('codex', 'codex', NPM)
    expect(installJob('codex')?.status).toBe('running')
    expect(installBusyKey()).toBe('codex')

    tauri.refreshCliLauncher.mockResolvedValue('/usr/local/bin/codex')
    exits.codex({ code: 0 })
    await vi.waitFor(() => expect(installJob('codex')?.status).toBe('success'))
    expect(installBusyKey()).toBeNull()
  })

  it('reports an installer that exits with an error as failed', async () => {
    await startInstallJob('codex', 'codex', NPM)
    exits.codex({ code: 1 })
    expect(installJob('codex')?.status).toBe('failed')
  })

  it('stops with a message when there is no result in 10 minutes', async () => {
    await startInstallJob('codex', 'codex', NPM)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(installJob('codex')?.status).toBe('failed')
    expect(installJob('codex')?.log).toContain('No result after 10 minutes')
    expect(tauri.killPty).toHaveBeenCalled()
  })

  it('forgets a cancelled job and frees the lock', async () => {
    await startInstallJob('codex', 'codex', NPM)
    cancelInstallJob('codex')
    expect(installJob('codex')).toBeUndefined()
    expect(installBusyKey()).toBeNull()
    expect(tauri.killPty).toHaveBeenCalled()
  })

  it('installs the essentials one after the other and marks each as it lands', async () => {
    const run = startEssentialsInstall(['claude', 'codex'])
    await vi.waitFor(() => expect(exits.claude).toBeDefined())
    expect(useInstallJobs.getState().essentials.steps).toEqual({
      claude: 'running',
      codex: 'pending',
    })

    tauri.refreshCliLauncher.mockResolvedValue('/usr/local/bin/claude')
    exits.claude({ code: 0 })
    await vi.waitFor(() => expect(exits.codex).toBeDefined())
    expect(useInstallJobs.getState().essentials.steps.claude).toBe('done')

    exits.codex({ code: 0 })
    await run
    expect(useInstallJobs.getState().essentials).toEqual({
      running: false,
      steps: { claude: 'done', codex: 'done' },
    })
  })

  it('stops the essentials queue and the installer it was running', async () => {
    void startEssentialsInstall(['claude', 'codex'])
    await vi.waitFor(() => expect(exits.claude).toBeDefined())
    stopEssentialsInstall()

    expect(useInstallJobs.getState().essentials).toEqual({ running: false, steps: {} })
    expect(installJob('claude')).toBeUndefined()
    expect(installBusyKey()).toBeNull()
  })
})
