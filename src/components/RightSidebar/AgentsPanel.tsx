import { useState } from 'react'

import { usePolling } from '../../hooks/usePolling'
import { useT } from '../../lib/i18n'
import { useClaudeChatStore } from '../../stores/claudeChatStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { AgentTree } from '../ClaudeChatView/AgentTree'
import { AgentLauncher } from '../ClaudeChatView/AgentLauncher'
import styles from './AgentsPanel.module.css'

/** The chat tab of the pane in focus, if it is a chat with a conversation. */
function useFocusedChatId(): string | null {
  const focus = useUiStore((s) => s.activeTerminal)
  return useProjectsStore((s) => {
    if (!focus) return null
    const terminal = s.projects
      .find((project) => project.id === focus.projectId)
      ?.terminals.find((item) => item.id === focus.terminalId)
    return terminal?.activeTabId ?? null
  })
}

/**
 * The agents of the chat in focus, as a live tree colored by model and cousin: what the lead
 * started, what those started in turn, and what each one is doing now.
 */
export function AgentsPanel() {
  const t = useT()
  const chatId = useFocusedChatId()
  const chat = useClaudeChatStore((s) => (chatId ? s.chats[chatId] : undefined))
  const [selected, setSelected] = useState<string | null>(null)
  const running = chat ? chat.taskOrder.some((id) => chat.tasks[id]?.status === 'running') : false
  const [now, setNow] = useState(() => Date.now())
  usePolling(() => setNow(Date.now()), 1000, running)

  if (!chat || !chatId) {
    return <p className={styles.empty}>{t('agentTree.panelEmpty')}</p>
  }
  return (
    <div className={styles.panel}>
      <div className={styles.head}>
        <span className={styles.title}>{t('agentTree.panelTitle')}</span>
        {chat.agent === 'claude' ? <AgentLauncher tabId={chatId} compact /> : null}
      </div>
      <AgentTree
        tasks={chat.tasks}
        order={chat.taskOrder}
        lead={{
          name: 'Claude',
          model: chat.activeModel,
          contextTokens: chat.contextTokens,
          busy: chat.busy,
        }}
        now={now}
        selected={selected}
        onSelect={(id) => setSelected(id === selected ? null : id)}
      />
    </div>
  )
}
