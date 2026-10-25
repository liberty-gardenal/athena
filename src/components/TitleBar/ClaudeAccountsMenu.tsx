import { confirm } from '@tauri-apps/plugin-dialog'
import { Check, Loader2, LogIn, Plus, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { useT } from '../../lib/i18n'
import {
  type ClaudeAccount,
  claudeAccountLoginCancel,
  DEFAULT_CLAUDE_ACCOUNT,
  listenClaudeAccountLogin,
  openInBrowser,
} from '../../lib/tauri'
import { useClaudeAccountsStore } from '../../stores/claudeAccountsStore'
import styles from './ClaudeAccountsMenu.module.css'

function accountName(account: ClaudeAccount, fallback: string): string {
  return account.label || account.email || fallback
}

function UsageBar({ value }: { value: number | undefined }) {
  const percent = Math.max(0, Math.min(100, value ?? 0))
  const level = percent >= 90 ? 'high' : percent >= 70 ? 'mid' : 'low'
  return (
    <span className={styles.bar} data-level={level} aria-hidden>
      <span style={{ width: `${percent}%` }} />
    </span>
  )
}

export function ClaudeAccountsMenu({
  open,
  onClose,
  onOpenDetails,
  onManage,
  inline = false,
}: {
  open: boolean
  onClose: () => void
  onOpenDetails: () => void
  /** Opens the agent accounts page; omitted on that page itself. */
  onManage?: () => void
  /** Rendered in a page instead of as a pop-over from the title bar. */
  inline?: boolean
}) {
  const t = useT()
  const ref = useRef<HTMLDivElement | null>(null)
  const accounts = useClaudeAccountsStore((s) => s.accounts)
  const usage = useClaudeAccountsStore((s) => s.usage)
  const loading = useClaudeAccountsStore((s) => s.loading)
  const signingIn = useClaudeAccountsStore((s) => s.signingIn)
  const { refresh, setActive, add, signIn, remove } = useClaudeAccountsStore.getState()
  const [adding, setAdding] = useState(false)
  const [label, setLabel] = useState('')
  const [loginLink, setLoginLink] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (open) void refresh().catch((cause) => setError(String(cause)))
  }, [open, refresh])

  useEffect(() => {
    if (!open || inline) return
    const onPointer = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node) && !signingIn) onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !signingIn) onClose()
    }
    window.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open, onClose, signingIn, inline])

  // The CLI prints the sign-in URL in case the browser did not open by itself.
  useEffect(() => {
    if (!signingIn) {
      setLoginLink(null)
      return
    }
    let off: (() => void) | undefined
    void listenClaudeAccountLogin(signingIn, (line) => {
      const url = /https:\/\/\S+/.exec(line)?.[0]
      if (url) setLoginLink(url)
    }).then((unlisten) => (off = unlisten))
    return () => off?.()
  }, [signingIn])

  if (!open) return null

  const startSignIn = async (id: string) => {
    setError(null)
    const ok = await signIn(id)
    if (!ok) setError(t('claudeAccounts.signInFailed'))
  }

  const createAccount = async () => {
    setError(null)
    try {
      const account = await add(label)
      setAdding(false)
      setLabel('')
      await startSignIn(account.id)
    } catch (cause) {
      setError(String(cause))
    }
  }

  const removeAccount = async (account: ClaudeAccount) => {
    const ok = await confirm(
      t('claudeAccounts.removeConfirm', { name: accountName(account, t('claudeAccounts.main')) }),
      { title: t('claudeAccounts.remove'), kind: 'warning' },
    )
    if (ok) await remove(account.id).catch((cause) => setError(String(cause)))
  }

  return (
    <div
      ref={ref}
      className={inline ? styles.inline : styles.menu}
      role={inline ? 'group' : 'dialog'}
      aria-label={t('claudeAccounts.title')}
    >
      <div className={styles.header}>
        <span>{t('claudeAccounts.title')}</span>
        {loading ? <Loader2 size={12} className={styles.spin} /> : null}
      </div>

      <ul className={styles.list}>
        {accounts.map((account) => {
          const accountUsage = usage[account.id]
          const name = accountName(
            account,
            account.id === DEFAULT_CLAUDE_ACCOUNT
              ? t('claudeAccounts.main')
              : t('claudeAccounts.unnamed'),
          )
          return (
            <li key={account.id} className={styles.row} data-active={account.active}>
              <button
                type="button"
                className={styles.pick}
                disabled={!account.loggedIn || account.active}
                onClick={() => void setActive(account.id)}
              >
                <span className={styles.identity}>
                  <span className={styles.name}>{name}</span>
                  <span className={styles.meta}>
                    {account.loggedIn
                      ? [account.label ? account.email : null, account.subscription]
                          .filter(Boolean)
                          .join(' · ') || t('claudeAccounts.signedIn')
                      : t('claudeAccounts.signedOut')}
                  </span>
                </span>
                {account.loggedIn ? (
                  <span className={styles.usage}>
                    <span className={styles.usageLine}>
                      <span>5h</span>
                      <UsageBar value={accountUsage?.five_hour.utilization} />
                      <span className={styles.usageValue}>
                        {accountUsage ? `${Math.round(accountUsage.five_hour.utilization)}%` : '—'}
                      </span>
                    </span>
                    <span className={styles.usageLine}>
                      <span>{t('claudeAccounts.week')}</span>
                      <UsageBar value={accountUsage?.seven_day.utilization} />
                      <span className={styles.usageValue}>
                        {accountUsage ? `${Math.round(accountUsage.seven_day.utilization)}%` : '—'}
                      </span>
                    </span>
                  </span>
                ) : null}
                {account.active ? <Check size={14} className={styles.check} /> : null}
              </button>
              {!account.loggedIn ? (
                <button
                  type="button"
                  className={styles.action}
                  disabled={signingIn !== null}
                  onClick={() => void startSignIn(account.id)}
                >
                  <LogIn size={12} />
                  {t('claudeAccounts.signIn')}
                </button>
              ) : null}
              {account.id !== DEFAULT_CLAUDE_ACCOUNT ? (
                <button
                  type="button"
                  className={styles.iconAction}
                  title={t('claudeAccounts.remove')}
                  aria-label={t('claudeAccounts.remove')}
                  disabled={signingIn !== null}
                  onClick={() => void removeAccount(account)}
                >
                  <Trash2 size={12} />
                </button>
              ) : null}
            </li>
          )
        })}
      </ul>

      {signingIn ? (
        <div className={styles.signing}>
          <Loader2 size={13} className={styles.spin} />
          <span>{t('claudeAccounts.signingIn')}</span>
          {loginLink ? (
            <button
              type="button"
              className={styles.link}
              onClick={() => void openInBrowser(loginLink)}
            >
              {t('claudeAccounts.openSignIn')}
            </button>
          ) : null}
          <button
            type="button"
            className={styles.link}
            onClick={() => void claudeAccountLoginCancel(signingIn)}
          >
            {t('common.cancel')}
          </button>
        </div>
      ) : adding ? (
        <form
          className={styles.addForm}
          onSubmit={(event) => {
            event.preventDefault()
            void createAccount()
          }}
        >
          <input
            className={styles.input}
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder={t('claudeAccounts.labelPlaceholder')}
            autoFocus
          />
          <button type="submit" className={styles.primary}>
            {t('claudeAccounts.createAndSignIn')}
          </button>
        </form>
      ) : (
        <button type="button" className={styles.add} onClick={() => setAdding(true)}>
          <Plus size={13} />
          {t('claudeAccounts.add')}
        </button>
      )}

      {error ? <p className={styles.error}>{error}</p> : null}

      <div className={styles.footer}>
        <span className={styles.hint}>{t('claudeAccounts.sharedHint')}</span>
        {onManage ? (
          <button
            type="button"
            className={styles.link}
            onClick={() => {
              onClose()
              onManage()
            }}
          >
            {t('claudeAccounts.manageAll')}
          </button>
        ) : null}
        <button
          type="button"
          className={styles.link}
          onClick={() => {
            onClose()
            onOpenDetails()
          }}
        >
          {t('claudeAccounts.details')}
        </button>
      </div>
    </div>
  )
}
