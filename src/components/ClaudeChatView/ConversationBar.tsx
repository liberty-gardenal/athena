import { History, Plug, Plus, Search } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'

import { type TFunction, useT } from '../../lib/i18n'
import { formatShortcut } from '../../lib/platform'
import { type ClaudeSessionMeta, listClaudeSessions } from '../../lib/tauri'
import styles from './ClaudeChatView.module.css'

function relative(ms: number, t: TFunction): string {
  const diff = Date.now() - ms
  if (diff < 60_000) return t('mod.justNow')
  if (diff < 3_600_000) return t('mod.minutesAgo', { count: Math.floor(diff / 60_000) })
  if (diff < 86_400_000) return t('mod.hoursAgo', { count: Math.floor(diff / 3_600_000) })
  return t('mod.daysAgo', { count: Math.floor(diff / 86_400_000) })
}

function fold(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
}

/**
 * The strip on top of a chat: start a fresh conversation (long ones carry a huge context into
 * every turn) or go back to an earlier one of this folder, like the IDE extensions' history.
 */
export function ConversationBar({
  cwd,
  sessionId,
  canBrowse,
  busy,
  historyOpen,
  openElsewhere,
  onHistoryOpenChange,
  onNew,
  onOpen,
  mcp,
}: {
  cwd: string
  sessionId: string | undefined
  /** Past conversations are read from Claude Code's own session files. */
  canBrowse: boolean
  busy: boolean
  historyOpen: boolean
  /** Sessions another chat tab already has open. */
  openElsewhere: ReadonlySet<string>
  onHistoryOpenChange: (open: boolean) => void
  onNew: () => void
  onOpen: (sessionId: string) => void
  /** The chat's MCP servers, for agents whose connections can be managed. */
  mcp?: { problems: number; onOpen: () => void }
}) {
  const t = useT()
  const newHint = `${t('claudeChat.newConversation')} (${formatShortcut('Ctrl+N')})`
  const historyHint = `${t('claudeChat.pastConversations')} (${formatShortcut('Ctrl+Shift+O')})`
  return (
    <div className={styles.conversationBar}>
      <button
        type="button"
        className={styles.conversationButton}
        onClick={onNew}
        disabled={busy}
        title={busy ? t('claudeChat.newConversationBusy') : newHint}
        aria-label={t('claudeChat.newConversation')}
      >
        <Plus size={14} />
        <span className={styles.conversationLabel}>{t('claudeChat.newConversation')}</span>
      </button>
      {canBrowse ? (
        <button
          type="button"
          className={styles.conversationButton}
          data-active={historyOpen}
          onClick={() => onHistoryOpenChange(!historyOpen)}
          title={historyHint}
          aria-label={t('claudeChat.pastConversations')}
          aria-expanded={historyOpen}
        >
          <History size={13} />
          <span className={styles.conversationLabel}>{t('claudeChat.pastConversationsShort')}</span>
        </button>
      ) : null}
      {historyOpen && canBrowse ? (
        <ConversationHistory
          cwd={cwd}
          sessionId={sessionId}
          openElsewhere={openElsewhere}
          onClose={() => onHistoryOpenChange(false)}
          onOpen={(id) => {
            onHistoryOpenChange(false)
            if (id !== sessionId) onOpen(id)
          }}
        />
      ) : null}
      {mcp ? (
        <button
          type="button"
          className={styles.conversationButton}
          onClick={mcp.onOpen}
          title={
            mcp.problems
              ? `${t('claudeChat.mcpPanel.hint')} · ${t('claudeChat.mcpPanel.problems', { count: mcp.problems })}`
              : t('claudeChat.mcpPanel.hint')
          }
          aria-label={t('claudeChat.mcpPanel.title')}
        >
          <Plug size={14} />
          <span className={styles.conversationLabel}>{t('claudeChat.mcpPanel.short')}</span>
          {mcp.problems ? <span className={styles.conversationCount}>{mcp.problems}</span> : null}
        </button>
      ) : null}
    </div>
  )
}

function ConversationHistory({
  cwd,
  sessionId,
  openElsewhere,
  onClose,
  onOpen,
}: {
  cwd: string
  sessionId: string | undefined
  openElsewhere: ReadonlySet<string>
  onClose: () => void
  onOpen: (sessionId: string) => void
}) {
  const t = useT()
  const ref = useRef<HTMLDivElement | null>(null)
  const [sessions, setSessions] = useState<ClaudeSessionMeta[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)

  useEffect(() => {
    let cancelled = false
    listClaudeSessions(cwd)
      .then((list) => {
        if (!cancelled) setSessions([...list].sort((a, b) => b.modified_at_ms - a.modified_at_ms))
      })
      .catch((cause) => {
        if (!cancelled) {
          setError(String(cause))
          setSessions([])
        }
      })
    return () => {
      cancelled = true
    }
  }, [cwd])

  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      const bar = ref.current?.parentElement
      if (bar && !bar.contains(event.target as Node)) onClose()
    }
    window.addEventListener('pointerdown', onPointer, true)
    return () => window.removeEventListener('pointerdown', onPointer, true)
  }, [onClose])

  const visible = useMemo(() => {
    const needle = fold(query.trim())
    if (!sessions) return []
    if (!needle) return sessions
    return sessions.filter((session) =>
      fold(`${session.title ?? ''} ${session.first_user_prompt ?? ''}`).includes(needle),
    )
  }, [sessions, query])

  useEffect(() => setCursor(0), [query])

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      setCursor((index) => Math.min(visible.length - 1, index + 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setCursor((index) => Math.max(0, index - 1))
    } else if (event.key === 'Enter' && visible[cursor]) {
      event.preventDefault()
      onOpen(visible[cursor].id)
    }
  }

  return (
    <div
      ref={ref}
      className={styles.historyPanel}
      role="dialog"
      aria-label={t('claudeChat.pastConversations')}
    >
      <label className={styles.historySearch}>
        <Search size={13} aria-hidden />
        <input
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={t('claudeChat.searchConversations')}
          aria-label={t('claudeChat.searchConversations')}
        />
      </label>
      <div className={styles.historyList} role="listbox">
        {sessions === null ? (
          <div className={styles.historyEmpty}>{t('mod.loadingSessions')}</div>
        ) : error ? (
          <div className={styles.historyEmpty}>{error}</div>
        ) : visible.length === 0 ? (
          <div className={styles.historyEmpty}>
            {sessions.length === 0
              ? t('claudeChat.noPastConversations')
              : t('mod.noSessionsMatchFilter')}
          </div>
        ) : (
          visible.map((session, index) => {
            const title =
              session.title ||
              session.first_user_prompt ||
              t('mod.sessionFallback', { id: session.id.slice(0, 8) })
            const current = session.id === sessionId
            return (
              <button
                key={session.id}
                type="button"
                role="option"
                aria-selected={index === cursor}
                className={styles.historyItem}
                data-cursor={index === cursor}
                data-current={current}
                onMouseEnter={() => setCursor(index)}
                onClick={() => onOpen(session.id)}
                title={session.first_user_prompt ?? title}
              >
                <span className={styles.historyTitle}>{title}</span>
                <span className={styles.historyMeta}>
                  {current ? (
                    <span className={styles.historyBadge}>{t('claudeChat.conversationHere')}</span>
                  ) : openElsewhere.has(session.id) ? (
                    <span className={styles.historyBadge}>{t('claudeChat.conversationOpen')}</span>
                  ) : null}
                  {relative(session.modified_at_ms, t)}
                </span>
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}
