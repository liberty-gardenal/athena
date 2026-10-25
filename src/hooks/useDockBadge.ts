import { getCurrentWindow } from '@tauri-apps/api/window'
import { useEffect } from 'react'

import type { Project } from '../lib/types'
import { useClaudeChatStore } from '../stores/claudeChatStore'
import { useProjectsStore } from '../stores/projectsStore'

/**
 * Agents that finished while unwatched, plus chats waiting on a permission answer: the same
 * "needs you" count Orca mirrors onto the Dock icon.
 */
export function dockBadgeCount(
  projects: Project[],
  pendingByTab: Record<string, { pending: unknown[] } | undefined>,
): number {
  let count = 0
  for (const project of projects) {
    if (project.archived) continue
    for (const terminal of project.terminals) {
      for (const tab of terminal.tabs) {
        if (tab.completionUnread || (pendingByTab[tab.id]?.pending.length ?? 0) > 0) count += 1
      }
    }
  }
  return count
}

/** Mirrors the count onto the macOS Dock icon (and Linux launchers); no-op where unsupported. */
export function useDockBadge(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return
    let shown = -1
    let supported = true
    const sync = () => {
      if (!supported) return
      const count = dockBadgeCount(
        useProjectsStore.getState().projects,
        useClaudeChatStore.getState().chats,
      )
      if (count === shown) return
      shown = count
      getCurrentWindow()
        .setBadgeCount(count > 0 ? count : undefined)
        .catch(() => {
          // Windows has no badge count; stop asking.
          supported = false
        })
    }
    sync()
    const offProjects = useProjectsStore.subscribe(sync)
    const offChats = useClaudeChatStore.subscribe(sync)
    return () => {
      offProjects()
      offChats()
      void getCurrentWindow()
        .setBadgeCount(undefined)
        .catch(() => undefined)
    }
  }, [enabled])
}
