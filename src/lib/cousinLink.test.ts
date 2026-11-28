import { describe, expect, it } from 'vitest'

import { useProjectsStore } from '../stores/projectsStore'
import type { ChatItem } from './claudeChat/protocol'
import {
  claudeChatsIn,
  codexSummaryForClaude,
  cousinWings,
  findTab,
  linkCousin,
  unlinkCousin,
} from './cousinLink'
import { makeDefaultTerminal } from './terminalFactory'
import type { Project } from './types'

const PROJECT_ID = 'cousin-project'

function setup() {
  const claude = makeDefaultTerminal({
    name: 'Claude',
    cwd: '/repo',
    firstTab: { type: 'claude', cwd: '/repo' },
  })
  const codex = makeDefaultTerminal({
    name: 'Codex',
    cwd: '/repo',
    firstTab: { type: 'codex', cwd: '/repo' },
  })
  const project: Project = {
    id: PROJECT_ID,
    name: 'Cousins',
    groupId: null,
    terminals: [claude, codex],
    layoutMode: 'auto',
    collapsed: false,
    createdAt: 1,
  }
  useProjectsStore.setState({ projects: [project] })
  useProjectsStore.getState().setPreferences({ claudeChatMaster: false })
  const ref = (terminal: typeof claude) => ({
    projectId: PROJECT_ID,
    terminalId: terminal.id,
    tabId: terminal.tabs[0].id,
  })
  return { claude: ref(claude), codex: ref(codex), project }
}

describe('cousin link', () => {
  it('lists the Claude chats of a project', () => {
    const { project, claude } = setup()
    expect(claudeChatsIn(project, true).map((chat) => chat.tabId)).toEqual([claude.tabId])
    expect(claudeChatsIn(project, false)).toEqual([])
  })

  it('links Codex to Claude: cousin on the Claude chat, Master mode on', () => {
    const { claude, codex } = setup()
    linkCousin(codex, claude)
    expect(findTab(codex.tabId)?.tab.cousinOf).toBe(claude.tabId)
    expect(findTab(claude.tabId)?.tab.cousins).toEqual(['codex'])
    expect(useProjectsStore.getState().preferences.claudeChatMaster).toBe(true)
  })

  it('folds a linked Codex pane into the wing of the Claude pane', () => {
    const { claude, codex } = setup()
    const project = () => useProjectsStore.getState().projects[0]
    expect(cousinWings(project()).nested.size).toBe(0)
    linkCousin(codex, claude)
    const { wings, nested } = cousinWings(project())
    expect([...nested]).toEqual([codex.terminalId])
    expect(wings.get(claude.terminalId)?.map((terminal) => terminal.id)).toEqual([codex.terminalId])
  })

  it('links an Antigravity chat as the antigravity cousin, apart from Codex', () => {
    const { claude, codex, project } = setup()
    const agy = makeDefaultTerminal({
      name: 'Antigravity',
      cwd: '/repo',
      firstTab: { type: 'antigravity', cwd: '/repo' },
    })
    useProjectsStore.setState({
      projects: [{ ...project, terminals: [...project.terminals, agy] }],
    })
    const agyRef = { projectId: PROJECT_ID, terminalId: agy.id, tabId: agy.tabs[0].id }
    linkCousin(codex, claude)
    linkCousin(agyRef, claude)
    expect(findTab(claude.tabId)?.tab.cousins).toEqual(['codex', 'antigravity'])
    unlinkCousin(agyRef)
    expect(findTab(claude.tabId)?.tab.cousins).toEqual(['codex'])
  })

  it('unlinking takes the cousin off the Claude chat', () => {
    const { claude, codex } = setup()
    linkCousin(codex, claude)
    unlinkCousin(codex)
    expect(findTab(codex.tabId)?.tab.cousinOf).toBeUndefined()
    expect(findTab(claude.tabId)?.tab.cousins).toBeUndefined()
  })
})

describe('summary for Claude', () => {
  const assistant = (id: string, blocks: unknown[]): ChatItem =>
    ({
      kind: 'assistant',
      id,
      blocks,
      finalized: 0,
      streaming: false,
      parentToolUseId: null,
    }) as ChatItem
  const items: ChatItem[] = [
    { kind: 'user', id: 'u1', text: 'fix the login', images: [] },
    assistant('a1', [
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } },
      { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: 'src/login.ts (+1)' } },
      { type: 'text', text: 'Fixed the redirect.' },
    ]),
    { kind: 'result', id: 'r1', durationMs: 1, isError: false, text: '' },
    { kind: 'notice', id: 'n1', tone: 'info', code: 'cousinTask', text: 'read' },
    { kind: 'user', id: 'u2', text: 'task from Claude', images: [] },
    assistant('a2', [{ type: 'text', text: 'Claude already has this.' }]),
    { kind: 'result', id: 'r2', durationMs: 1, isError: false, text: '' },
  ]

  it('tells what the person did, leaving out the tasks Claude delegated', () => {
    const summary = codexSummaryForClaude(items, null)
    expect(summary?.lastId).toBe('r2')
    expect(summary?.text).toContain('1. Asked: fix the login')
    expect(summary?.text).toContain('Codex answered: Fixed the redirect.')
    expect(summary?.text).toContain('Files edited: src/login.ts')
    expect(summary?.text).toContain('Commands run: 1')
    expect(summary?.text).not.toContain('task from Claude')
  })

  it('has nothing to send after the last update', () => {
    expect(codexSummaryForClaude(items, 'r2')).toBeNull()
    expect(codexSummaryForClaude(items, 'r1')).toBeNull()
  })
})
