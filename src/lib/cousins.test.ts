import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  cousinsAvailable: vi.fn(),
  cousinsMcpConfigPath: vi.fn(),
}))
vi.mock('./tauri', () => tauri)

import { useProjectsStore } from '../stores/projectsStore'
import { cousinsClaudeArgs, installedCousins, resetCousinsForTests } from './cousins'

function setFeature(on: boolean) {
  const preferences = useProjectsStore.getState().preferences
  useProjectsStore.setState({
    preferences: {
      ...preferences,
      enabledFeatures: { ...preferences.enabledFeatures, cousins: on },
    },
  })
}

describe('cousin agents', () => {
  beforeEach(() => {
    resetCousinsForTests()
    tauri.cousinsAvailable.mockReset()
    tauri.cousinsMcpConfigPath.mockReset()
    setFeature(true)
  })

  it('keeps only the cousins it knows, asked once', async () => {
    tauri.cousinsAvailable.mockResolvedValue([
      { id: 'codex', path: '/bin/codex' },
      { id: 'other', path: '/bin/x' },
    ])
    expect(await installedCousins()).toEqual(['codex'])
    await installedCousins()
    expect(tauri.cousinsAvailable).toHaveBeenCalledTimes(1)
  })

  it('hands Claude the server only for connected cousins with the feature on', async () => {
    tauri.cousinsMcpConfigPath.mockResolvedValue('/tmp/cousins.json')
    expect(await cousinsClaudeArgs(['codex'])).toEqual(['--mcp-config', '/tmp/cousins.json'])
    expect(tauri.cousinsMcpConfigPath).toHaveBeenCalledWith(['codex'], undefined)
    await cousinsClaudeArgs(['codex'], [], 'chat-1')
    expect(tauri.cousinsMcpConfigPath).toHaveBeenLastCalledWith(['codex'], 'chat-1')
    expect(await cousinsClaudeArgs([])).toEqual([])
    expect(await cousinsClaudeArgs(['codex'], ['--mcp-config', '/tmp/cousins.json'])).toEqual([])
    setFeature(false)
    expect(await cousinsClaudeArgs(['codex'])).toEqual([])
    setFeature(true)
    tauri.cousinsMcpConfigPath.mockResolvedValue(null)
    expect(await cousinsClaudeArgs(['kimi'])).toEqual([])
  })
})
