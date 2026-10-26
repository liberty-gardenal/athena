import { mostUrgent, type SessionStatus, tabsStatus } from '../lib/sessionStatus'
import type { SubTab, Terminal } from '../lib/types'
import { useClaudeChatStore } from '../stores/claudeChatStore'
import { useTerminalsStore } from '../stores/terminalsStore'

/** Live status of a set of tabs; the selectors return a string, so rows rerender only on change. */
function useTabsStatus(groups: readonly (readonly SubTab[])[]): SessionStatus {
  const ptyWorking = useTerminalsStore((state) =>
    groups
      .flat()
      .filter((tab) => tab.ptyId && state.byPtyId[tab.ptyId]?.status === 'working')
      .map((tab) => tab.ptyId)
      .join(','),
  )
  const chats = useClaudeChatStore((state) =>
    groups
      .flat()
      .map((tab) => {
        const chat = state.chats[tab.id]
        return chat ? `${tab.id}:${chat.busy ? 1 : 0}${chat.pending.length > 0 ? 1 : 0}` : ''
      })
      .join(','),
  )
  const working = new Set(ptyWorking.split(',').filter(Boolean))
  const chatState = new Map(
    chats
      .split(',')
      .filter(Boolean)
      .map((item) => {
        const [id, flags] = item.split(':')
        return [id, { busy: flags[0] === '1', pending: flags[1] === '1' ? [true] : [] }] as const
      }),
  )
  return mostUrgent(
    groups.map((tabs) =>
      tabsStatus(
        tabs,
        (ptyId) => working.has(ptyId),
        (tabId) => chatState.get(tabId),
      ),
    ),
  )
}

export function useTerminalStatus(terminal: Terminal): SessionStatus {
  return useTabsStatus([terminal.tabs])
}

export function useProjectStatus(terminals: readonly Terminal[]): SessionStatus {
  return useTabsStatus(terminals.map((terminal) => terminal.tabs))
}
