import { describe, expect, it } from 'vitest'

import { jumpSessions, recentSessions } from './jumpRanking'
import type { Project } from './types'

type TabSeed = { id: string; lastUsedAt?: number; completionUnread?: boolean }

function project(id: string, terminals: { id: string; tabs: TabSeed[] }[]): Project {
  return {
    id,
    name: id,
    groupId: null,
    layoutMode: 'auto',
    collapsed: false,
    createdAt: 0,
    terminals: terminals.map((terminal) => ({
      id: terminal.id,
      name: terminal.id,
      cwd: '/code',
      activeTabId: terminal.tabs[0].id,
      tabs: terminal.tabs.map((tab) => ({
        type: 'claude',
        name: `tab ${tab.id}`,
        cwd: '/code',
        ...tab,
      })),
    })),
  } as unknown as Project
}

describe('recentSessions', () => {
  const projects = [
    project('site', [
      { id: 'old', tabs: [{ id: 'a', lastUsedAt: 10 }] },
      { id: 'finished', tabs: [{ id: 'b', lastUsedAt: 5, completionUnread: true }] },
      { id: 'asking', tabs: [{ id: 'c', lastUsedAt: 1 }] },
      { id: 'current', tabs: [{ id: 'd', lastUsedAt: 50 }] },
    ]),
  ]
  const sessions = jumpSessions(projects, { c: { pending: [{}] } })

  it('puts sessions that need you first, then finished, then by recency', () => {
    expect(recentSessions(sessions, undefined).map((s) => s.terminalId)).toEqual([
      'asking',
      'finished',
      'current',
      'old',
    ])
  })

  it('leaves out the idle pane already in front', () => {
    expect(recentSessions(sessions, 'current').map((s) => s.terminalId)).not.toContain('current')
  })

  it('names a row after its active tab unless the pane was renamed', () => {
    expect(sessions.find((s) => s.terminalId === 'old')?.name).toBe('tab a')
  })
})
