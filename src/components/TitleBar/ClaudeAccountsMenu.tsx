import { confirm } from '@tauri-apps/plugin-dialog'
import { Check, Copy, KeyRound, Loader2, LogIn, Plus, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { useT } from '../../lib/i18n'
import {
  type ClaudeAccount,
  claudeAccountCodeLoginCancel,
  claudeAccountCodeLoginFinish,
  claudeAccountCodeLoginStart,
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

/**
 * Sign-in by code, for an account whose owner is elsewhere: the link opens on their browser, they
 * sign in to claude.ai, and the page ends on a code they send back to paste here.
 */
function CodeSignIn({
  accountId,
  onDone,
  onCancel,
}: {
  accountId: string
  onDone: () => void
  onCancel: () => void
}) {
  const t = useT()
  const [url, setUrl] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const [state, setState] = useState<'starting' | 'waiting' | 'connecting' | 'failed'>('starting')
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let live = true
    setState('starting')
    setUrl(null)
    setError(null)
    claudeAccountCodeLoginStart(accountId)
      .then((link) => {
        if (!live) return
        setUrl(link)
        setState('waiting')
      })
      .catch((cause) => {
        if (!live) return
        setError(String(cause))
        setState('failed')
      })
    return () => {
      live = false
    }
  }, [accountId, attempt])

  // Leaving without finishing ends the waiting Claude process.
  useEffect(
    () => () => void claudeAccountCodeLoginCancel(accountId).catch(() => undefined),
    [accountId],
  )

  const finish = async () => {
    setState('connecting')
    setError(null)
    try {
      await claudeAccountCodeLoginFinish(accountId, code)
      onDone()
    } catch (cause) {
      setError(String(cause))
      setState('failed')
    }
  }

  return (
    <div className={styles.codeSignIn}>
      <p className={styles.codeHint}>{t('claudeAccounts.code.hint')}</p>
      {state === 'starting' ? (
        <div className={styles.codeRow}>
          <Loader2 size={13} className={styles.spin} />
          <span>{t('claudeAccounts.code.starting')}</span>
        </div>
      ) : null}
      {url ? (
        <div className={styles.codeRow}>
          <input
            className={styles.input}
            value={url}
            readOnly
            onFocus={(event) => event.currentTarget.select()}
            aria-label={t('claudeAccounts.code.link')}
          />
          <button
            type="button"
            className={styles.iconAction}
            title={t('claudeAccounts.code.copy')}
            aria-label={t('claudeAccounts.code.copy')}
            onClick={() =>
              void navigator.clipboard.writeText(url).then(() => {
                setCopied(true)
                window.setTimeout(() => setCopied(false), 1500)
              })
            }
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
          </button>
        </div>
      ) : null}
      {url && state !== 'failed' ? (
        <form
          className={styles.addForm}
          onSubmit={(event) => {
            event.preventDefault()
            if (code.trim()) void finish()
          }}
        >
          <input
            className={styles.input}
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder={t('claudeAccounts.code.placeholder')}
            aria-label={t('claudeAccounts.code.placeholder')}
            disabled={state === 'connecting'}
            autoFocus
          />
          <button
            type="submit"
            className={styles.primary}
            disabled={!code.trim() || state === 'connecting'}
          >
            {state === 'connecting'
              ? t('claudeAccounts.code.connecting')
              : t('claudeAccounts.code.connect')}
          </button>
        </form>
      ) : null}
      {error ? <p className={styles.error}>{error}</p> : null}
      <div className={styles.codeRow}>
        {url && state !== 'failed' ? (
          <button type="button" className={styles.link} onClick={() => void openInBrowser(url)}>
            {t('claudeAccounts.code.openHere')}
          </button>
        ) : null}
        {state === 'failed' ? (
          <button
            type="button"
            className={styles.link}
            onClick={() => {
              setCode('')
              setAttempt((n) => n + 1)
            }}
          >
            {t('claudeAccounts.code.newLink')}
          </button>
        ) : null}
        <button type="button" className={styles.link} onClick={onCancel}>
          {t('common.cancel')}
        </button>
      </div>
    </div>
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
  /** The account being signed in by code, when that panel is open. */
  const [codeFor, setCodeFor] = useState<string | null>(null)
  const busy = signingIn !== null || codeFor !== null

  useEffect(() => {
    if (open) void refresh().catch((cause) => setError(String(cause)))
  }, [open, refresh])

  useEffect(() => {
    if (!open || inline) return
    const onPointer = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node) && !busy) onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open, onClose, busy, inline])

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

  const createAccount = async (by: 'browser' | 'code') => {
    setError(null)
    try {
      const account = await add(label)
      setAdding(false)
      setLabel('')
      if (by === 'code') setCodeFor(account.id)
      else await startSignIn(account.id)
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
                <>
                  <button
                    type="button"
                    className={styles.action}
                    disabled={busy}
                    onClick={() => void startSignIn(account.id)}
                  >
                    <LogIn size={12} />
                    {t('claudeAccounts.signIn')}
                  </button>
                  <button
                    type="button"
                    className={styles.iconAction}
                    title={t('claudeAccounts.code.signIn')}
                    aria-label={t('claudeAccounts.code.signIn')}
                    disabled={busy}
                    onClick={() => setCodeFor(account.id)}
                  >
                    <KeyRound size={12} />
                  </button>
                </>
              ) : null}
              {account.id !== DEFAULT_CLAUDE_ACCOUNT ? (
                <button
                  type="button"
                  className={styles.iconAction}
                  title={t('claudeAccounts.remove')}
                  aria-label={t('claudeAccounts.remove')}
                  disabled={busy}
                  onClick={() => void removeAccount(account)}
                >
                  <Trash2 size={12} />
                </button>
              ) : null}
            </li>
          )
        })}
      </ul>

      {codeFor ? (
        <CodeSignIn
          accountId={codeFor}
          onDone={() => {
            setCodeFor(null)
            void refresh().catch(() => undefined)
          }}
          onCancel={() => setCodeFor(null)}
        />
      ) : signingIn ? (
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
            void createAccount('browser')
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
          <button
            type="button"
            className={styles.secondary}
            onClick={() => void createAccount('code')}
            title={t('claudeAccounts.code.createHint')}
          >
            <KeyRound size={12} />
            {t('claudeAccounts.code.create')}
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
