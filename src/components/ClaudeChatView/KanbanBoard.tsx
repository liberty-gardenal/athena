import { Check, KanbanSquare, MessageSquare, RotateCcw, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'

import {
  type KanbanAction,
  type KanbanCard,
  kanbanCards,
  type KanbanColumn,
  kanbanMessage,
} from '../../lib/claudeChat/kanban'
import { useT } from '../../lib/i18n'
import { useClaudeChatStore } from '../../stores/claudeChatStore'
import { agentKind, KIND_LABELS } from './AgentTree'
import styles from './KanbanBoard.module.css'

const COLUMNS: KanbanColumn[] = ['todo', 'working', 'done']
const EMPTY_TASKS = {}
const EMPTY: never[] = []

/** What the person said on each card, this app run (the chat keeps the real record). */
const notes = new Map<string, { action: KanbanAction; text: string; at: number }[]>()

function CardView({ tabId, card }: { tabId: string; card: KanbanCard }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [comment, setComment] = useState('')
  const noteKey = `${tabId}\u0000${card.key}`
  const [sent, setSent] = useState(() => notes.get(noteKey) ?? [])
  const kind = card.agent ? agentKind(card.agent) : null

  const act = (action: KanbanAction) => {
    if (action === 'comment' && !comment.trim()) return
    const store = useClaudeChatStore.getState()
    store.send(tabId, kanbanMessage(action, card, comment))
    const status = store.chats[tabId]?.status
    if (status === 'exited' || status === 'idle') void store.restart(tabId)
    const next = [...sent, { action, text: comment.trim(), at: Date.now() }]
    notes.set(noteKey, next)
    setSent(next)
    setComment('')
  }

  return (
    <li className={styles.card} data-failed={card.failed === true} data-kind={kind ?? undefined}>
      <button type="button" className={styles.cardHead} onClick={() => setOpen(!open)}>
        <span className={styles.cardTitle}>{card.title}</span>
        {kind ? <span className={styles.cardBadge}>{KIND_LABELS[kind]}</span> : null}
        {sent.length ? (
          <span className={styles.cardCount} title={t('kanban.sentCount', { count: sent.length })}>
            <MessageSquare size={11} />
            {sent.length}
          </span>
        ) : null}
      </button>
      {card.detail ? <p className={styles.cardDetail}>{card.detail}</p> : null}
      {open ? (
        <div className={styles.cardBody}>
          {sent.map((note) => (
            <p key={note.at} className={styles.note} data-action={note.action}>
              {note.action === 'approve'
                ? t('kanban.approved')
                : note.action === 'redo'
                  ? t('kanban.redoAsked')
                  : null}
              {note.text ? ` ${note.text}` : ''}
            </p>
          ))}
          <textarea
            className={styles.comment}
            value={comment}
            rows={2}
            placeholder={t('kanban.commentPlaceholder')}
            onChange={(event) => setComment(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                act('comment')
              }
            }}
          />
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.action}
              disabled={!comment.trim()}
              onClick={() => act('comment')}
            >
              <MessageSquare size={12} />
              {t('kanban.comment')}
            </button>
            <button type="button" className={styles.action} onClick={() => act('redo')}>
              <RotateCcw size={12} />
              {t('kanban.redo')}
            </button>
            {card.column === 'done' ? (
              <button
                type="button"
                className={`${styles.action} ${styles.approve}`}
                onClick={() => act('approve')}
              >
                <Check size={12} />
                {t('kanban.approve')}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  )
}

/** The board of one Claude chat, in a drawer on the right. */
function Board({ tabId, onClose }: { tabId: string; onClose: () => void }) {
  const t = useT()
  const items = useClaudeChatStore((s) => s.chats[tabId]?.items ?? EMPTY)
  const tasks = useClaudeChatStore((s) => s.chats[tabId]?.tasks ?? EMPTY_TASKS)
  const order = useClaudeChatStore((s) => s.chats[tabId]?.taskOrder ?? EMPTY)
  const cards = useMemo(() => kanbanCards(items, tasks, order), [items, tasks, order])

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [onClose])

  return createPortal(
    <div className={styles.backdrop} onMouseDown={onClose}>
      <aside
        className={styles.drawer}
        aria-label={t('kanban.title')}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className={styles.head}>
          <KanbanSquare size={15} />
          <span className={styles.title}>{t('kanban.title')}</span>
          <button
            type="button"
            className={styles.close}
            onClick={onClose}
            aria-label={t('kanban.close')}
          >
            <X size={14} />
          </button>
        </header>
        {cards.length === 0 ? (
          <p className={styles.empty}>{t('kanban.empty')}</p>
        ) : (
          <div className={styles.columns}>
            {COLUMNS.map((column) => {
              const list = cards.filter((card) => card.column === column)
              return (
                <section key={column} className={styles.column} data-column={column}>
                  <h3 className={styles.columnTitle}>
                    {t(`kanban.column.${column}`)}
                    <span className={styles.columnCount}>{list.length}</span>
                  </h3>
                  <ul className={styles.cards}>
                    {list.map((card) => (
                      <CardView key={card.key} tabId={tabId} card={card} />
                    ))}
                  </ul>
                </section>
              )
            })}
          </div>
        )}
      </aside>
    </div>,
    document.body,
  )
}

/** The composer button that opens the chat's Kanban board, with how much is in progress. */
export function KanbanButton({ tabId }: { tabId: string }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const items = useClaudeChatStore((s) => s.chats[tabId]?.items ?? EMPTY)
  const tasks = useClaudeChatStore((s) => s.chats[tabId]?.tasks ?? EMPTY_TASKS)
  const order = useClaudeChatStore((s) => s.chats[tabId]?.taskOrder ?? EMPTY)
  const working = useMemo(
    () => kanbanCards(items, tasks, order).filter((card) => card.column === 'working').length,
    [items, tasks, order],
  )
  return (
    <>
      <button
        type="button"
        className={styles.trigger}
        onClick={() => setOpen(true)}
        title={t('kanban.hint')}
      >
        <KanbanSquare size={13} />
        {t('kanban.button')}
        {working ? <span className={styles.triggerCount}>{working}</span> : null}
      </button>
      {open ? <Board tabId={tabId} onClose={() => setOpen(false)} /> : null}
    </>
  )
}
