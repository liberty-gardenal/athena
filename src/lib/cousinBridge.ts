/**
 * Runs the tasks a Claude chat delegates to Codex or Antigravity inside the chat of that agent
 * linked to it, when one is open: the athena-cousins server asks Athena first
 * (`cousin-bridge://run`), and only runs the agent headless when no linked chat can take it now.
 */

import { useClaudeChatStore } from '../stores/claudeChatStore'
import { useProjectsStore } from '../stores/projectsStore'
import { isLinkableCousin } from './cousinLink'
import { type CousinBridgeReply, cousinBridgeReply, listenCousinBridge } from './tauri'

let installed = false

/** Tabs of `agent` linked to this Claude chat, the most recently used first. */
export function linkedCousinTabs(claudeTabId: string, agent = 'codex'): string[] {
  return useProjectsStore
    .getState()
    .projects.flatMap((project) => project.terminals)
    .flatMap((terminal) => terminal.tabs)
    .filter((tab) => tab.type === agent && tab.cousinOf === claudeTabId)
    .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
    .map((tab) => tab.id)
}

export function installCousinBridge(): void {
  if (installed) return
  installed = true
  void listenCousinBridge((run) => {
    const reply = (result: CousinBridgeReply) =>
      void cousinBridgeReply(run.id, result).catch(() => undefined)
    if (!isLinkableCousin(run.agent)) return reply({ status: 'unavailable' })
    const store = useClaudeChatStore.getState()
    for (const tabId of linkedCousinTabs(run.chatId, run.agent)) {
      const outcome = store.runCousinTask(tabId, run.task, run.mode === 'write' ? 'write' : 'read')
      if (!outcome) continue
      reply({ status: 'accepted' })
      void outcome.then(({ ok, text }) => reply({ status: 'done', ok, text }))
      return
    }
    reply({ status: 'unavailable' })
  })
}
