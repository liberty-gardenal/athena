import { describe, expect, it } from 'vitest'

import { sidebarTerminalDisplayName, tabDisplayName, terminalTag } from './terminalFactory'
import type { Project, Terminal } from './types'

// A sidebar row prefers a live auto-derived title (Claude's session title, or the active
// sub-tab's agent-type name) over Terminal.name — but an explicit rename (customName) has to
// win over that, or it's silently shadowed forever. Regression coverage for that priority.

function terminalWith(overrides: Partial<Terminal>): Terminal {
  return {
    id: 't1',
    name: 'claude',
    cwd: '/tmp',
    activeTabId: 'tab1',
    disabled: false,
    laneVisible: null,
    tabs: [{ id: 'tab1', type: 'claude', name: 'claude', cwd: '/tmp', lastUsedAt: 0, ptyId: null }],
    ...overrides,
  }
}

describe('sidebarTerminalDisplayName', () => {
  it('prefers the live chat title when the terminal was never renamed', () => {
    const terminal = terminalWith({})
    expect(sidebarTerminalDisplayName(terminal, 'Fix the login bug')).toBe('Fix the login bug')
  })

  it('falls back to the active sub-tab name when there is no chat title', () => {
    const terminal = terminalWith({})
    expect(sidebarTerminalDisplayName(terminal, null)).toBe('claude')
  })

  it('falls back to the terminal name when there is no active sub-tab', () => {
    const terminal = terminalWith({ name: 'My Pane', tabs: [], activeTabId: 'missing' })
    expect(sidebarTerminalDisplayName(terminal, null)).toBe('My Pane')
  })

  it('an explicit rename wins over the chat title', () => {
    const terminal = terminalWith({ name: 'tests', customName: true })
    expect(sidebarTerminalDisplayName(terminal, 'Fix the login bug')).toBe('tests')
  })

  it('an explicit rename wins over the active sub-tab name', () => {
    const terminal = terminalWith({ name: 'tests', customName: true })
    expect(sidebarTerminalDisplayName(terminal, null)).toBe('tests')
  })
})

describe('project tags', () => {
  const project = (terminals: Terminal[]): Project => ({
    id: 'p',
    name: 'Athena',
    acronym: 'ATHN',
    groupId: null,
    terminals,
    layoutMode: 'auto',
    collapsed: false,
    createdAt: 0,
  })

  it('names an agent pane after its agent and the project acronym', () => {
    const first = terminalWith({ id: 'a' })
    const p = project([first])
    expect(sidebarTerminalDisplayName(first, 'Fix the login bug', terminalTag(p, first))).toBe(
      'claude - ATHN',
    )
  })

  it('numbers the second pane of the same agent', () => {
    const first = terminalWith({ id: 'a' })
    const second = terminalWith({ id: 'b' })
    const p = project([first, second])
    expect(sidebarTerminalDisplayName(second, null, terminalTag(p, second))).toBe('claude - ATHN 2')
  })

  it('keeps a rename and leaves content panes untagged', () => {
    const renamed = terminalWith({ id: 'a', name: 'tests', customName: true })
    const web = terminalWith({ id: 'w', kind: 'web' })
    const p = project([renamed, web])
    expect(sidebarTerminalDisplayName(renamed, null, terminalTag(p, renamed))).toBe('tests')
    expect(terminalTag(p, web)).toBeNull()
  })

  it('tags phone chat titles the same way', () => {
    const first = terminalWith({ id: 'a' })
    const p = project([first])
    expect(tabDisplayName(p, first, first.tabs[0])).toBe('claude - ATHN')
  })
})
