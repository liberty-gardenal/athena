import { describe, expect, it } from 'vitest'

import type { Project } from '../lib/types'
import { dockBadgeCount } from './useDockBadge'

function project(tabs: { id: string; completionUnread?: boolean }[], archived = false): Project {
  return {
    id: 'p',
    name: 'p',
    groupId: null,
    terminals: [{ id: 't', tabs, activeTabId: tabs[0]?.id ?? '' }],
    layoutMode: 'auto',
    collapsed: false,
    createdAt: 0,
    archived,
  } as unknown as Project
}

describe('dockBadgeCount', () => {
  it('counts finished agents and chats waiting on a permission answer once each', () => {
    const projects = [project([{ id: 'a', completionUnread: true }, { id: 'b' }, { id: 'c' }])]
    const chats = { b: { pending: [{}] }, a: { pending: [{}] } }
    expect(dockBadgeCount(projects, chats)).toBe(2)
  })

  it('ignores archived projects and quiet tabs', () => {
    expect(dockBadgeCount([project([{ id: 'a', completionUnread: true }], true)], {})).toBe(0)
    expect(dockBadgeCount([project([{ id: 'a' }])], {})).toBe(0)
  })
})
