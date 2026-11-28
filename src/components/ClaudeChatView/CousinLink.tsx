import { Check, ChevronRight, Link2, LoaderCircle, Send, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'

import { useSidebarChatTitle } from '../../hooks/useSidebarChatTitle'
import type { ChatTask } from '../../lib/claudeChat/protocol'
import {
  claudeChatsIn,
  codexSummaryForClaude,
  type LinkableCousin,
  linkCousin,
  type TabRef,
  unlinkCousin,
} from '../../lib/cousinLink'
import { COUSIN_NAMES } from '../../lib/cousins'
import { useT } from '../../lib/i18n'
import type { SubTab } from '../../lib/types'
import { useClaudeChatStore } from '../../stores/claudeChatStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import styles from './ClaudeChatView.module.css'

function reveal(ref: TabRef) {
  const projects = useProjectsStore.getState()
  projects.setActiveTab(ref.projectId, ref.terminalId, ref.tabId)
  projects.revealTerminal(ref.projectId, ref.terminalId)
  const ui = useUiStore.getState()
  ui.setActiveTerminal(ref.projectId, ref.terminalId)
  ui.setActiveView('workspace')
  ui.requestPaneFocus(ref.terminalId)
}

/** A Claude chat as the sidebar names it: its conversation title, else the tab name. */
function ChatName({ tab }: { tab: SubTab }) {
  const title = useSidebarChatTitle(tab)
  return <span className={styles.cousinTaskText}>{title ?? tab.name}</span>
}

/**
 * The composer chip of a Codex or Antigravity chat that links it to a Claude chat as its cousin,
 * in one click.
 */
export function CousinLinkChip({
  codex,
  cousinOf,
  agent = 'codex',
}: {
  codex: TabRef
  cousinOf?: string
  agent?: LinkableCousin
}) {
  const t = useT()
  const hint = t('claudeChat.cousinLinkHint', { agent: COUSIN_NAMES[agent] })
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement | null>(null)
  const project = useProjectsStore((s) => s.projects.find((p) => p.id === codex.projectId))
  const chatDefault = useProjectsStore((s) => s.preferences.claudeChatView ?? true)
  const chats = useMemo(() => claudeChatsIn(project, chatDefault), [project, chatDefault])
  const linked = chats.find((chat) => chat.tabId === cousinOf) ?? null

  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('pointerdown', close, true)
    window.addEventListener('keydown', escape, true)
    return () => {
      window.removeEventListener('pointerdown', close, true)
      window.removeEventListener('keydown', escape, true)
    }
  }, [open])

  // One Claude chat in the project: one click links it.
  const onClick = () => {
    if (!linked && chats.length === 1) {
      linkCousin(codex, chats[0])
      return
    }
    setOpen(!open)
  }

  return (
    <div className={styles.cousins} ref={ref}>
      <button
        type="button"
        className={styles.masterChip}
        data-on={Boolean(linked)}
        aria-expanded={open}
        onClick={onClick}
        title={chats.length ? hint : t('claudeChat.cousinLinkNone')}
      >
        <Link2 size={13} />
        {linked ? t('claudeChat.cousinLinked') : t('claudeChat.cousinLink')}
      </button>
      {open ? (
        <div className={styles.cousinsMenu} role="menu" aria-label={t('claudeChat.cousinLink')}>
          <p className={styles.cousinsNote}>
            {chats.length ? hint : t('claudeChat.cousinLinkNone')}
          </p>
          {linked ? (
            <>
              <button
                type="button"
                role="menuitem"
                className={styles.cousinsItem}
                onClick={() => {
                  setOpen(false)
                  reveal(linked)
                }}
              >
                <ChevronRight size={13} />
                <span>{t('claudeChat.cousinGoToClaude')}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={styles.cousinsItem}
                onClick={() => {
                  setOpen(false)
                  unlinkCousin(codex)
                }}
              >
                <X size={13} />
                <span>{t('claudeChat.cousinUnlink')}</span>
              </button>
            </>
          ) : null}
          {chats.length > 1 ? (
            <p className={styles.cousinsNote}>{t('claudeChat.cousinLinkPick')}</p>
          ) : null}
          {chats.length > 1
            ? chats.map((chat) => (
                <button
                  key={chat.tabId}
                  type="button"
                  role="menuitemradio"
                  aria-checked={chat.tabId === cousinOf}
                  className={styles.cousinsItem}
                  onClick={() => {
                    setOpen(false)
                    linkCousin(codex, chat)
                  }}
                >
                  <span className={styles.cousinsCheck} data-on={chat.tabId === cousinOf}>
                    {chat.tabId === cousinOf ? <Check size={11} /> : null}
                  </span>
                  <ChatName tab={chat.tab} />
                </button>
              ))
            : null}
        </div>
      ) : null}
    </div>
  )
}

/** The last Codex item already summarised to Claude, per Codex tab (this app run). */
const sentUpTo = new Map<string, string>()

/** Sends Claude a short summary of what the person did directly in this Codex chat. */
export function SendToClaudeChip({
  codexTabId,
  claudeTabId,
  agent = 'codex',
}: {
  codexTabId: string
  claudeTabId: string
  agent?: LinkableCousin
}) {
  const t = useT()
  const items = useClaudeChatStore((s) => s.chats[codexTabId]?.items)
  const busy = useClaudeChatStore((s) => s.chats[codexTabId]?.busy ?? false)
  const [sentId, setSentId] = useState(() => sentUpTo.get(codexTabId) ?? null)
  // Built only between turns: a streaming answer is not worth summarising yet.
  const summary = useMemo(
    () => (items && !busy ? codexSummaryForClaude(items, sentId, agent) : null),
    [items, busy, sentId, agent],
  )
  const send = () => {
    if (!summary) return
    const store = useClaudeChatStore.getState()
    const status = store.chats[claudeTabId]?.status
    store.send(claudeTabId, summary.text)
    if (status === 'exited' || status === 'idle') void store.restart(claudeTabId)
    sentUpTo.set(codexTabId, summary.lastId)
    setSentId(summary.lastId)
  }
  return (
    <button
      type="button"
      className={styles.masterChip}
      onClick={send}
      disabled={!summary}
      title={t('claudeChat.sendToClaudeHint')}
    >
      <Send size={13} />
      {t('claudeChat.sendToClaude')}
    </button>
  )
}

const EMPTY_TASKS: Record<string, ChatTask> = {}
const VISIBLE_TASKS = 4

/** The tasks the linked Claude chat handed to this cousin, newest first, above its composer. */
export function CousinTasks({
  claudeTabId,
  agent = 'codex',
}: {
  claudeTabId: string
  agent?: LinkableCousin
}) {
  const t = useT()
  const tasks = useClaudeChatStore((s) => s.chats[claudeTabId]?.tasks ?? EMPTY_TASKS)
  const results = useClaudeChatStore((s) => s.chats[claudeTabId]?.toolResults)
  const [openId, setOpenId] = useState<string | null>(null)
  const list = useMemo(
    () =>
      Object.values(tasks)
        .filter((task) => task.agentType === agent)
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, VISIBLE_TASKS),
    [tasks, agent],
  )

  return (
    <div className={styles.cousinTasks} aria-label={t('claudeChat.cousinTasks')}>
      <div className={styles.cousinTasksTitle}>{t('claudeChat.cousinTasks')}</div>
      {list.length === 0 ? (
        <p className={styles.cousinsNote}>
          {t('claudeChat.cousinTasksEmpty', { agent: COUSIN_NAMES[agent] })}
        </p>
      ) : (
        list.map((task) => {
          const result = results?.[task.id]
          const expanded = openId === task.id
          return (
            <div key={task.id} className={styles.cousinTask} data-status={task.status}>
              <button
                type="button"
                className={styles.cousinTaskRow}
                aria-expanded={expanded}
                onClick={() => setOpenId(expanded ? null : task.id)}
              >
                {task.status === 'running' ? (
                  <LoaderCircle size={12} className={styles.cousinTaskSpin} />
                ) : task.status === 'completed' ? (
                  <Check size={12} />
                ) : (
                  <X size={12} />
                )}
                <span className={styles.cousinTaskText}>{task.description}</span>
                <ChevronRight size={12} className={styles.cousinTaskChevron} />
              </button>
              {expanded ? (
                <pre className={styles.cousinTaskBody}>
                  {[task.prompt, result?.content].filter(Boolean).join('\n\n—\n\n')}
                </pre>
              ) : null}
            </div>
          )
        })
      )}
    </div>
  )
}
