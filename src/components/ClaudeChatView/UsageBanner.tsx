import { X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { loadClaudeUsage } from '../../lib/claudeUsageCache'
import { type MessageKey, useT } from '../../lib/i18n'
import { type ClaudeUsage, type ClaudeUsageWindow, openInBrowser } from '../../lib/tauri'
import { useClaudeAccountsStore } from '../../stores/claudeAccountsStore'
import { useUiStore } from '../../stores/uiStore'
import styles from './ClaudeChatView.module.css'

/** The banner shows from this share of a window on, like the IDE extensions. */
export const LIMIT_WARN_AT = 75
const LIMIT_ALERT_AT = 90
const USAGE_URL = 'https://claude.ai/settings/usage'
const UPGRADE_URL = 'https://claude.ai/upgrade'

/** Banners closed this session; a new window or the alert level brings one back. */
const dismissed = new Set<string>()

type WindowKey = 'session' | 'weekly'

export function limitWarning(
  usage: ClaudeUsage | null | undefined,
): { window: WindowKey; data: ClaudeUsageWindow } | null {
  if (!usage) return null
  const weekly = usage.seven_day
  const session = usage.five_hour
  const top =
    weekly.utilization >= session.utilization
      ? { window: 'weekly' as const, data: weekly }
      : { window: 'session' as const, data: session }
  return top.data.utilization >= LIMIT_WARN_AT ? top : null
}

/** "2h", "45m" or "3d 4h" until `resetsAt`. */
export function resetIn(resetsAt: string, now = Date.now()): string {
  const diff = new Date(resetsAt).getTime() - now
  if (!Number.isFinite(diff) || diff <= 0) return '0m'
  const hours = Math.floor(diff / 3_600_000)
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`
  if (hours >= 1) return `${hours}h`
  return `${Math.max(1, Math.floor(diff / 60_000))}m`
}

/** Usage of the account this chat runs on, live for the active one. */
function useChatAccountUsage(accountId: string | undefined) {
  const accounts = useClaudeAccountsStore((s) => s.accounts)
  const perAccount = useClaudeAccountsStore((s) => s.usage)
  const active = useUiStore((s) => s.claudeUsage)
  const account = accounts.find((a) => (accountId ? a.id === accountId : a.active))
  const usage = !account || account.active ? active : (perAccount[account.id] ?? null)
  return { account, usage }
}

/** Ticks once a minute so reset countdowns stay current. */
function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(id)
  }, [])
  return now
}

function Meter({
  label,
  window: data,
  now,
}: {
  label: string
  window: ClaudeUsageWindow
  now: number
}) {
  const t = useT()
  const percent = Math.max(0, Math.min(100, Math.round(data.utilization)))
  const level = percent >= LIMIT_ALERT_AT ? 'high' : percent >= LIMIT_WARN_AT ? 'mid' : 'low'
  return (
    <div className={styles.usageMeter}>
      <div className={styles.usageMeterHead}>
        <span>{label}</span>
        <span className={styles.usageMeterValue}>{percent}%</span>
      </div>
      <span className={styles.usageMeterBar} data-level={level} aria-hidden>
        <span style={{ width: `${percent}%` }} />
      </span>
      {data.resets_at ? (
        <span className={styles.usageMeterReset}>
          {t('claudeChat.usageResetsIn', { time: resetIn(data.resets_at, now) })}
        </span>
      ) : null}
    </div>
  )
}

function UsagePanel({
  accountId,
  onClose,
}: {
  accountId: string | undefined
  onClose: () => void
}) {
  const t = useT()
  const ref = useRef<HTMLDivElement | null>(null)
  const now = useMinuteClock()
  const { account, usage } = useChatAccountUsage(accountId)

  useEffect(() => {
    void loadClaudeUsage(true)
    void useClaudeAccountsStore.getState().refreshUsage()
  }, [])

  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [onClose])

  const rows: [MessageKey, string | null | undefined][] = [
    ['claudeChat.usageAuth', t('claudeChat.usageAuthClaude')],
    ['claudeChat.usageEmail', account?.email],
    ['claudeChat.usagePlan', account?.subscription ? `Claude ${account.subscription}` : null],
  ]

  return (
    <div
      ref={ref}
      className={styles.usagePanel}
      role="dialog"
      aria-label={t('claudeChat.usageTitle')}
    >
      <div className={styles.usagePanelHead}>
        <span>{t('claudeChat.usageTitle')}</span>
        <button
          type="button"
          className={styles.usagePanelClose}
          onClick={onClose}
          aria-label={t('common.close')}
        >
          <X size={14} />
        </button>
      </div>
      <div className={styles.usageSection}>{t('claudeChat.usageAccount')}</div>
      {rows.map(([key, value]) =>
        value ? (
          <div key={key} className={styles.usageRow}>
            <span>{t(key)}</span>
            <span className={styles.usageRowValue}>{value}</span>
          </div>
        ) : null,
      )}
      <div className={styles.usageSection}>{t('claudeChat.usageSection')}</div>
      {usage ? (
        <>
          <Meter label={t('claudeChat.usageSession')} window={usage.five_hour} now={now} />
          <Meter label={t('claudeChat.usageWeekly')} window={usage.seven_day} now={now} />
          {usage.seven_day_opus.utilization > 0 ? (
            <Meter label={t('claudeChat.usageOpus')} window={usage.seven_day_opus} now={now} />
          ) : null}
          {(usage.model_limits ?? []).map((limit) => (
            <Meter key={limit.model} label={limit.model} window={limit} now={now} />
          ))}
        </>
      ) : (
        <p className={styles.usageEmpty}>{t('claudeChat.usageUnavailable')}</p>
      )}
      <button
        type="button"
        className={styles.usageLink}
        onClick={() => void openInBrowser(USAGE_URL)}
      >
        {t('claudeChat.usageManage')}
      </button>
    </div>
  )
}

/** The bar above the composer when a usage window runs low, with the usage panel behind it. */
export function UsageBanner({ accountId, busy }: { accountId: string | undefined; busy: boolean }) {
  const t = useT()
  const now = useMinuteClock()
  const { usage } = useChatAccountUsage(accountId)
  const [panel, setPanel] = useState(false)
  const [, setClosed] = useState(0)

  // A finished turn is when usage moves; the cache keeps this to one read a minute.
  useEffect(() => {
    if (!busy) void loadClaudeUsage()
  }, [busy])

  const warning = limitWarning(usage)
  const level = warning && warning.data.utilization >= LIMIT_ALERT_AT ? 'alert' : 'warn'
  const key = warning ? `${warning.window}:${warning.data.resets_at}:${level}` : ''
  const show = warning && !dismissed.has(key)

  return (
    <div className={styles.usageAnchor}>
      {panel ? <UsagePanel accountId={accountId} onClose={() => setPanel(false)} /> : null}
      {show ? (
        <div className={styles.usageBanner} data-level={level} role="status">
          <span className={styles.usageBannerText}>
            {t(warning.window === 'weekly' ? 'claudeChat.limitWeekly' : 'claudeChat.limitSession', {
              percent: String(Math.round(warning.data.utilization)),
            })}
            {warning.data.resets_at ? (
              <>
                {' · '}
                {t('claudeChat.usageResetsIn', { time: resetIn(warning.data.resets_at, now) })}
              </>
            ) : null}
            {' · '}
            <button
              type="button"
              className={styles.usageBannerLink}
              onClick={() => void openInBrowser(UPGRADE_URL)}
            >
              {t('claudeChat.usageGetMore')}
            </button>
            {' · '}
            <button
              type="button"
              className={styles.usageBannerLink}
              onClick={() => setPanel(!panel)}
              aria-expanded={panel}
            >
              {t('claudeChat.usageView')}
            </button>
          </span>
          <button
            type="button"
            className={styles.usageBannerClose}
            onClick={() => {
              dismissed.add(key)
              setClosed((n) => n + 1)
            }}
            aria-label={t('common.close')}
          >
            <X size={13} />
          </button>
        </div>
      ) : null}
    </div>
  )
}
