import { Inbox, Loader2, RefreshCw, TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'

import { useT } from '../../lib/i18n'
import styles from './StateNotice.module.css'

export type StateNoticeKind = 'loading' | 'empty' | 'error'

/**
 * One look for the three moments every screen has: waiting, nothing here yet, something failed.
 * An error always offers a way out (retry or another action), never a dead end.
 */
export function StateNotice({
  kind,
  title,
  hint,
  onRetry,
  retryLabel,
  action,
  compact = false,
}: {
  kind: StateNoticeKind
  title: string
  hint?: ReactNode
  onRetry?: () => void
  retryLabel?: string
  /** An extra button beside retry, for the one-click way forward. */
  action?: { label: string; run: () => void }
  /** Inline inside a card instead of filling a view. */
  compact?: boolean
}) {
  const t = useT()
  const Icon = kind === 'loading' ? Loader2 : kind === 'error' ? TriangleAlert : Inbox
  return (
    <div className={styles.root} data-kind={kind} data-compact={compact} role="status">
      <Icon size={compact ? 14 : 20} className={kind === 'loading' ? styles.spin : undefined} />
      <div className={styles.copy}>
        <span className={styles.title}>{title}</span>
        {hint ? <span className={styles.hint}>{hint}</span> : null}
      </div>
      {onRetry || action ? (
        <div className={styles.actions}>
          {onRetry ? (
            <button type="button" className={styles.button} onClick={onRetry}>
              <RefreshCw size={12} />
              {retryLabel ?? t('common.retry')}
            </button>
          ) : null}
          {action ? (
            <button
              type="button"
              className={`${styles.button} ${styles.primary}`}
              onClick={action.run}
            >
              {action.label}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
