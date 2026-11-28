import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useProjectsStore } from '../stores/projectsStore'
import { relaunchAgentPty } from './agentRelaunch'
import { recordClaudeLaunch } from './claudeMcpConfigs'
import { restartPty } from './tauri'

vi.mock('./tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tauri')>()),
  agentHooksSettingsPath: vi.fn(async () => 'C:\\Temp\\hooks.json'),
  restartPty: vi.fn(async ({ id }: { id: string }) => ({ id })),
  playwrightMcpConfigPath: vi.fn(async () => 'C:\\Temp\\playwright-mcp.json'),
  aiMemoryDetect: vi.fn(async () => ({ installed: false })),
}))

beforeEach(() => {
  vi.mocked(restartPty).mockClear()
  recordClaudeLaunch('pty-1', false)
  const { preferences } = useProjectsStore.getState()
  useProjectsStore.setState({
    preferences: {
      ...preferences,
      enabledFeatures: { ...preferences.enabledFeatures, playwright: true },
    },
  })
})

// Every relaunch of a Claude pane keeps its MCP servers and hooks (#248).
describe('relaunchAgentPty', () => {
  it('relaunches Claude with its MCP servers and hooks', async () => {
    await relaunchAgentPty({ ptyId: 'pty-1', agent: 'claude', cwd: 'C:\\repo' })

    const args = vi.mocked(restartPty).mock.calls[0][0].extraArgs ?? []
    expect(args).toEqual(expect.arrayContaining(['--mcp-config', 'C:\\Temp\\playwright-mcp.json']))
    expect(args).toEqual(expect.arrayContaining(['--settings', 'C:\\Temp\\hooks.json']))
  })

  it('hands a Claude inside WSL its MCP servers and hooks in guest form', async () => {
    await relaunchAgentPty({
      ptyId: 'pty-1',
      agent: 'claude',
      cwd: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo',
    })

    const args = vi.mocked(restartPty).mock.calls[0][0].extraArgs ?? []
    expect(args).toEqual(
      expect.arrayContaining(['--mcp-config', '/mnt/c/Temp/playwright-mcp.json']),
    )
    expect(args).toEqual(expect.arrayContaining(['--settings', '/mnt/c/Temp/hooks.json']))
    expect(args.some((arg) => arg.includes('C:\\'))).toBe(false)
  })

  it('passes a failed restart on', async () => {
    vi.mocked(restartPty).mockRejectedValueOnce(new Error('spawn failed'))

    await expect(
      relaunchAgentPty({ ptyId: 'pty-1', agent: 'claude', cwd: 'C:\\repo' }),
    ).rejects.toThrow('spawn failed')
  })
})
