import { describe, expect, it } from 'vitest'

import { mostUrgent, tabsStatus } from './sessionStatus'
import type { SubTab } from './types'

const tab = (id: string, patch: Partial<SubTab> = {}): SubTab =>
  ({ id, type: 'claude', name: id, cwd: '/p', ptyId: null, ...patch }) as SubTab

describe('session status', () => {
  it('shows a chat working, waiting on you, or done', () => {
    const none = () => undefined
    expect(tabsStatus([tab('a')], () => false, none)).toBeNull()
    expect(
      tabsStatus(
        [tab('a')],
        () => false,
        () => ({ busy: true, pending: [] }),
      ),
    ).toBe('running')
    expect(
      tabsStatus(
        [tab('a')],
        () => false,
        () => ({ busy: true, pending: [1] }),
      ),
    ).toBe('waiting')
    expect(tabsStatus([tab('a', { completionUnread: true })], () => false, none)).toBe('done')
  })

  it('counts a terminal by its pty and lets working beat done', () => {
    const tabs = [tab('a', { ptyId: 'p1' }), tab('b', { completionUnread: true })]
    expect(
      tabsStatus(
        tabs,
        (id) => id === 'p1',
        () => undefined,
      ),
    ).toBe('running')
    expect(mostUrgent(['done', null, 'running'])).toBe('running')
    expect(mostUrgent(['done', 'waiting', 'running'])).toBe('waiting')
    expect(mostUrgent([null, null])).toBeNull()
  })
})
