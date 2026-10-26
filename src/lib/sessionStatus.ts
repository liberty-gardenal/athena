import type { SubTab } from './types'

/**
 * What a sidebar row tells at a glance: an agent waiting on the person, one still working, or one
 * that finished and has not been looked at. Waiting wins over working, working over done.
 */
export type SessionStatus = 'waiting' | 'running' | 'done' | null

type ChatLike = { busy: boolean; pending: readonly unknown[] } | undefined

export function tabsStatus(
  tabs: readonly SubTab[],
  ptyWorking: (ptyId: string) => boolean,
  chatOf: (tabId: string) => ChatLike,
): SessionStatus {
  let running = false
  let done = false
  for (const tab of tabs) {
    const chat = chatOf(tab.id)
    if (chat && chat.pending.length > 0) return 'waiting'
    if (chat?.busy || (tab.ptyId && ptyWorking(tab.ptyId))) running = true
    if (tab.completionUnread) done = true
  }
  return running ? 'running' : done ? 'done' : null
}

/** The most urgent status among several rows. */
export function mostUrgent(statuses: readonly SessionStatus[]): SessionStatus {
  for (const status of ['waiting', 'running', 'done'] as const) {
    if (statuses.includes(status)) return status
  }
  return null
}
