import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  handler: null as null | ((run: Record<string, unknown>) => void),
  replies: [] as unknown[][],
}))
vi.mock('./tauri', () => ({
  listenCousinBridge: (handler: (run: Record<string, unknown>) => void) => {
    tauri.handler = handler
    return Promise.resolve(() => undefined)
  },
  cousinBridgeReply: (id: string, result: unknown) => {
    tauri.replies.push([id, result])
    return Promise.resolve()
  },
}))

import { useClaudeChatStore } from '../stores/claudeChatStore'
import { useProjectsStore } from '../stores/projectsStore'
import { installCousinBridge, linkedCousinTabs } from './cousinBridge'
import { makeDefaultTerminal } from './terminalFactory'

function setup() {
  const codex = makeDefaultTerminal({
    name: 'Codex',
    cwd: '/r',
    firstTab: { type: 'codex', cwd: '/r' },
  })
  codex.tabs[0] = { ...codex.tabs[0], cousinOf: 'claude-tab' }
  useProjectsStore.setState({
    projects: [
      {
        id: 'p',
        name: 'P',
        groupId: null,
        terminals: [codex],
        layoutMode: 'auto',
        collapsed: false,
        createdAt: 1,
      },
    ],
  })
  return codex.tabs[0].id
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('cousin bridge', () => {
  beforeEach(() => {
    tauri.replies = []
    installCousinBridge()
  })

  it('finds the Codex tabs linked to a Claude chat', () => {
    const codexTab = setup()
    expect(linkedCousinTabs('claude-tab')).toEqual([codexTab])
    expect(linkedCousinTabs('other')).toEqual([])
  })

  it('runs the task in the linked Codex chat and answers with its outcome', async () => {
    const codexTab = setup()
    const runCousinTask = vi.fn(() => Promise.resolve({ ok: true, text: 'done it' }))
    useClaudeChatStore.setState({ runCousinTask })
    tauri.handler?.({ id: 'r1', chatId: 'claude-tab', agent: 'codex', mode: 'write', task: 'x' })
    await flush()
    expect(runCousinTask).toHaveBeenCalledWith(codexTab, 'x', 'write')
    expect(tauri.replies).toEqual([
      ['r1', { status: 'accepted' }],
      ['r1', { status: 'done', ok: true, text: 'done it' }],
    ])
  })

  it('declines when no linked chat can take it, so Codex runs headless', async () => {
    setup()
    useClaudeChatStore.setState({ runCousinTask: vi.fn(() => null) })
    tauri.handler?.({ id: 'r2', chatId: 'claude-tab', agent: 'codex', mode: 'read', task: 'x' })
    tauri.handler?.({ id: 'r3', chatId: 'claude-tab', agent: 'kimi', mode: 'read', task: 'x' })
    await flush()
    expect(tauri.replies).toEqual([
      ['r2', { status: 'unavailable' }],
      ['r3', { status: 'unavailable' }],
    ])
  })
})
