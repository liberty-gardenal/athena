import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useProjectsStore } from '../stores/projectsStore'
import {
  claudeMcpAddLine,
  resetSecondBrainForTests,
  secondBrainAcpServers,
  secondBrainClaudeArgs,
  secondBrainVault,
} from './secondBrain'
import { EMPTY_PROJECTS_FILE } from './types'

const tauri = vi.hoisted(() => ({
  brainDefaultVault: vi.fn(async () => '/vaults/brain' as string | null),
  brainLaunch: vi.fn(async (vault: string, cwd?: string | null) => ({
    command: '/app/athena-brain',
    args: ['serve', '--vault', vault, ...(cwd ? ['--allow-write', 'proj-context'] : [])],
  })),
  brainMcpConfigPath: vi.fn(async () => '/tmp/athena-brain-mcp-1.json'),
  brainCodexConfigWrite: vi.fn(async () => undefined),
  brainOpenCodeConfigWrite: vi.fn(async () => undefined),
}))

vi.mock('./tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tauri')>()),
  ...tauri,
  saveProjectsFile: vi.fn(async () => undefined),
}))

function setFeature(on: boolean, vault?: string) {
  const { preferences } = useProjectsStore.getState()
  useProjectsStore.setState({
    preferences: {
      ...preferences,
      enabledFeatures: { ...preferences.enabledFeatures, secondBrain: on },
      secondBrainVault: vault,
    },
  })
}

beforeEach(() => {
  useProjectsStore.setState({ ...structuredClone(EMPTY_PROJECTS_FILE), hydrated: true })
  resetSecondBrainForTests()
  vi.clearAllMocks()
})

describe('second brain', () => {
  it('stays out of every agent while the feature is off', async () => {
    setFeature(false)
    expect(await secondBrainVault()).toBeNull()
    expect(await secondBrainClaudeArgs('/code')).toEqual([])
    expect(await secondBrainAcpServers('/code')).toEqual([])
    expect(tauri.brainDefaultVault).not.toHaveBeenCalled()
  })

  it('uses the chosen vault, else the one Obsidian has open (asked once)', async () => {
    setFeature(true, '/my/vault')
    expect(await secondBrainVault()).toBe('/my/vault')
    setFeature(true)
    expect(await secondBrainVault()).toBe('/vaults/brain')
    expect(await secondBrainVault()).toBe('/vaults/brain')
    expect(tauri.brainDefaultVault).toHaveBeenCalledTimes(1)
  })

  it('gives a chat one --mcp-config, never twice', async () => {
    setFeature(true)
    expect(await secondBrainClaudeArgs('/code')).toEqual([
      '--mcp-config',
      '/tmp/athena-brain-mcp-1.json',
    ])
    expect(
      await secondBrainClaudeArgs('/code', ['--mcp-config', '/tmp/athena-brain-mcp-1.json']),
    ).toEqual([])
  })

  it('describes the stdio server for ACP agents', async () => {
    setFeature(true)
    expect(await secondBrainAcpServers('/code/proj')).toEqual([
      {
        name: 'brain',
        command: '/app/athena-brain',
        args: ['serve', '--vault', '/vaults/brain', '--allow-write', 'proj-context'],
        env: [],
      },
    ])
  })

  it('quotes paths with spaces in the copyable claude mcp add line', () => {
    expect(
      claudeMcpAddLine({
        command: '/Applications/Athena.app/Contents/MacOS/athena-brain',
        args: ['serve', '--vault', "/Mobile Documents/it's mine"],
      }),
    ).toBe(
      "claude mcp add --scope user brain -- /Applications/Athena.app/Contents/MacOS/athena-brain serve --vault '/Mobile Documents/it'\\''s mine'",
    )
  })
})
