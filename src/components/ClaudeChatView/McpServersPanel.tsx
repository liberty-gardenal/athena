import {
  ArrowLeft,
  Check,
  Copy,
  ExternalLink,
  LogIn,
  LogOut,
  Power,
  RefreshCw,
  Settings2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { usePolling } from '../../hooks/usePolling'
import {
  filterMcpServers,
  groupMcpServers,
  isBrowserUrl,
  mcpDisplayName,
  type McpServerStatus,
  type McpServerView,
} from '../../lib/claudeChat/mcpServers'
import { type MessageKey, useT } from '../../lib/i18n'
import { openInBrowser } from '../../lib/tauri'
import { onWindowActivity } from '../../lib/windowActivity'
import { useClaudeChatStore } from '../../stores/claudeChatStore'
import styles from './McpServersPanel.module.css'

const STATUS_KEYS: Record<McpServerStatus, MessageKey> = {
  connected: 'claudeChat.mcpStatus.connected',
  'needs-auth': 'claudeChat.mcpStatus.needsAuth',
  failed: 'claudeChat.mcpStatus.failed',
  pending: 'claudeChat.mcpStatus.pending',
  disabled: 'claudeChat.mcpStatus.disabled',
}

const SCOPE_KEYS: Record<string, MessageKey> = {
  user: 'claudeChat.mcpPanel.scope.user',
  project: 'claudeChat.mcpPanel.scope.project',
  local: 'claudeChat.mcpPanel.scope.local',
  dynamic: 'claudeChat.mcpPanel.scope.dynamic',
  plugin: 'claudeChat.mcpPanel.scope.plugin',
  claudeai: 'claudeChat.mcpPanel.scope.claudeai',
  enterprise: 'claudeChat.mcpPanel.scope.enterprise',
  other: 'claudeChat.mcpPanel.scope.other',
}

/** Status is read every so often only while something is about to change. */
const POLL_MS = 2000
/** A sign-in abandoned in the browser stops being waited for after this long. */
const AUTH_WAIT_MS = 5 * 60_000

type AuthInProgress = { name: string; url: string; selfCompletes: boolean; startedAt: number }

function StatusPill({ status }: { status: McpServerStatus }) {
  const t = useT()
  return (
    <span className={styles.pill} data-status={status}>
      {t(STATUS_KEYS[status])}
    </span>
  )
}

/** The chat's MCP servers: their state, sign-in, reconnecting and turning them on or off. */
export function McpServersPanel({
  tabId,
  onClose,
  onManage,
}: {
  tabId: string
  onClose: () => void
  /** Opens where servers are added and removed; absent when that feature is off. */
  onManage?: () => void
}) {
  const t = useT()
  const [servers, setServers] = useState<McpServerView[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [auth, setAuth] = useState<AuthInProgress | null>(null)
  const [confirmSignOut, setConfirmSignOut] = useState(false)
  const [copied, setCopied] = useState(false)
  const filterRef = useRef<HTMLInputElement | null>(null)

  const refresh = useCallback(async () => {
    const control = useClaudeChatStore.getState().mcpControl(tabId)
    if (!control) {
      setLoadError(t('claudeChat.mcpPanel.notRunning'))
      return
    }
    try {
      setServers(await control.list())
      setLoadError(null)
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    }
  }, [tabId, t])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const server = servers?.find((item) => item.name === selected) ?? null
  const anyPending = servers?.some((item) => item.status === 'pending') ?? false
  usePolling(() => void refresh(), POLL_MS, Boolean(auth) || anyPending)

  // The sign-in ended: the server connected, or the person never came back to it.
  useEffect(() => {
    if (!auth) return
    const done = servers?.find((item) => item.name === auth.name)?.status === 'connected'
    if (done || Date.now() - auth.startedAt > AUTH_WAIT_MS) setAuth(null)
  }, [auth, servers])

  /** Runs one action on a server, then reads the list again. */
  const act = useCallback(
    async (key: string, action: () => Promise<void>) => {
      setBusyAction(key)
      setActionError(null)
      try {
        await action()
      } catch (error) {
        setActionError(error instanceof Error ? error.message : String(error))
      }
      await refresh()
      setBusyAction(null)
    },
    [refresh],
  )

  // A claude.ai connector is connected on the website; coming back is the moment to check it.
  useEffect(() => {
    if (!auth || auth.selfCompletes) return
    const name = auth.name
    return onWindowActivity((active) => {
      if (!active) return
      const control = useClaudeChatStore.getState().mcpControl(tabId)
      if (control) void act('check', () => control.reconnect(name))
    })
  }, [auth, tabId, act])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      if (selected) setSelected(null)
      else onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [selected, onClose])

  useEffect(() => {
    if (!selected) filterRef.current?.focus()
    setActionError(null)
    setConfirmSignOut(false)
  }, [selected])

  const groups = useMemo(
    () => groupMcpServers(filterMcpServers(servers ?? [], query)),
    [servers, query],
  )

  const control = () => useClaudeChatStore.getState().mcpControl(tabId)

  const authenticate = (target: McpServerView) =>
    act('auth', async () => {
      const start = await control()?.authenticate(target.name)
      if (!start?.authUrl) return
      if (!isBrowserUrl(start.authUrl)) throw new Error(t('claudeChat.mcpPanel.badUrl'))
      setAuth({
        name: target.name,
        url: start.authUrl,
        selfCompletes: start.selfCompletes,
        startedAt: Date.now(),
      })
      await openInBrowser(start.authUrl)
    })

  const copyLink = (url: string) => {
    void navigator.clipboard.writeText(url).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }

  const detail = (target: McpServerView) => {
    const facts: [MessageKey, string][] = [
      ['claudeChat.mcpPanel.scopeLabel', t(SCOPE_KEYS[target.scope] ?? SCOPE_KEYS.other)],
      ['claudeChat.mcpPanel.transport', target.transport],
      ['claudeChat.mcpPanel.address', target.address],
      ['claudeChat.mcpPanel.version', target.version],
    ]
    const waiting = auth?.name === target.name ? auth : null
    const needsAuth = target.status === 'needs-auth'
    return (
      <div className={styles.detail}>
        <button type="button" className={styles.back} onClick={() => setSelected(null)}>
          <ArrowLeft size={14} />
          {t('claudeChat.mcpPanel.back')}
        </button>
        <div className={styles.detailHead}>
          <span className={styles.detailName}>{mcpDisplayName(target.name)}</span>
          <StatusPill status={target.status} />
        </div>
        {target.error ? <p className={styles.error}>{target.error}</p> : null}
        {actionError ? (
          <p className={styles.error} role="alert">
            {actionError}
          </p>
        ) : null}
        {waiting ? (
          <div className={styles.waiting} role="status">
            <p>
              {t(
                waiting.selfCompletes
                  ? 'claudeChat.mcpPanel.authWaiting'
                  : 'claudeChat.mcpPanel.authWaitingConnector',
              )}
            </p>
            <div className={styles.waitingActions}>
              <button
                type="button"
                className={styles.linkButton}
                onClick={() => void openInBrowser(waiting.url)}
              >
                <ExternalLink size={12} />
                {t('claudeChat.mcpPanel.openAgain')}
              </button>
              <button
                type="button"
                className={styles.linkButton}
                onClick={() => copyLink(waiting.url)}
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                {t('claudeChat.mcpPanel.copyLink')}
              </button>
            </div>
          </div>
        ) : null}
        <div className={styles.actions}>
          {target.canAuthenticate && target.status !== 'disabled' ? (
            <button
              type="button"
              className={needsAuth ? styles.primary : styles.secondary}
              disabled={busyAction !== null}
              onClick={() => void authenticate(target)}
            >
              <LogIn size={14} />
              {t(
                needsAuth ? 'claudeChat.mcpPanel.authenticate' : 'claudeChat.mcpPanel.signInAgain',
              )}
            </button>
          ) : null}
          {target.status !== 'disabled' ? (
            <button
              type="button"
              className={styles.secondary}
              disabled={busyAction !== null}
              onClick={() => void act('check', async () => control()?.reconnect(target.name))}
            >
              <RefreshCw size={14} className={busyAction === 'check' ? styles.spin : undefined} />
              {t('claudeChat.mcpPanel.check')}
            </button>
          ) : null}
          {target.canToggle ? (
            <button
              type="button"
              className={styles.secondary}
              disabled={busyAction !== null}
              onClick={() =>
                void act('toggle', async () =>
                  control()?.setEnabled?.(target.name, target.status === 'disabled'),
                )
              }
            >
              <Power size={14} />
              {t(
                target.status === 'disabled'
                  ? 'claudeChat.mcpPanel.enable'
                  : 'claudeChat.mcpPanel.disable',
              )}
            </button>
          ) : null}
          {target.canSignOut && target.status === 'connected' ? (
            <button
              type="button"
              className={styles.secondary}
              disabled={busyAction !== null}
              onClick={() => {
                if (!confirmSignOut) {
                  setConfirmSignOut(true)
                  return
                }
                setConfirmSignOut(false)
                void act('signOut', async () => control()?.signOut?.(target.name))
              }}
            >
              <LogOut size={14} />
              {t(
                confirmSignOut
                  ? 'claudeChat.mcpPanel.signOutConfirm'
                  : 'claudeChat.mcpPanel.signOut',
              )}
            </button>
          ) : null}
        </div>
        <dl className={styles.facts}>
          {facts
            .filter(([, value]) => value)
            .map(([key, value]) => (
              <div key={key} className={styles.fact}>
                <dt>{t(key)}</dt>
                <dd>{value}</dd>
              </div>
            ))}
        </dl>
        {target.tools.length ? (
          <div className={styles.tools}>
            <div className={styles.toolsTitle}>
              {t('claudeChat.mcpPanel.tools', { count: target.tools.length })}
            </div>
            <ul className={styles.toolList}>
              {target.tools.map((tool) => (
                <li key={tool.name} className={styles.tool}>
                  <span className={styles.toolName}>{tool.name}</span>
                  {tool.readOnly ? (
                    <span className={styles.toolTag}>{t('claudeChat.mcpPanel.readOnly')}</span>
                  ) : tool.destructive ? (
                    <span className={styles.toolTag} data-destructive="true">
                      {t('claudeChat.mcpPanel.destructive')}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    )
  }

  return createPortal(
    <div
      className={styles.backdrop}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-label={t('claudeChat.mcpPanel.title')}
      >
        <header className={styles.header}>
          <h2 className={styles.title}>{t('claudeChat.mcpPanel.title')}</h2>
          <button
            type="button"
            className={styles.close}
            onClick={onClose}
            aria-label={t('claudeChat.mcpPanel.close')}
          >
            <X size={15} />
          </button>
        </header>
        {server ? (
          detail(server)
        ) : (
          <>
            <input
              ref={filterRef}
              className={styles.filter}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('claudeChat.mcpPanel.filter')}
              aria-label={t('claudeChat.mcpPanel.filter')}
            />
            <div className={styles.list}>
              {loadError ? (
                <div className={styles.notice} role="alert">
                  <p>{loadError}</p>
                  <button
                    type="button"
                    className={styles.linkButton}
                    onClick={() => void refresh()}
                  >
                    <RefreshCw size={12} />
                    {t('claudeChat.mcpPanel.retry')}
                  </button>
                </div>
              ) : servers === null ? (
                <p className={styles.notice}>{t('claudeChat.mcpPanel.loading')}</p>
              ) : groups.length === 0 ? (
                <p className={styles.notice}>
                  {t(query.trim() ? 'claudeChat.mcpPanel.noMatch' : 'claudeChat.mcpNone')}
                </p>
              ) : (
                groups.map((group) => (
                  <section key={group.scope} className={styles.group}>
                    <h3 className={styles.groupTitle}>
                      {t(SCOPE_KEYS[group.scope])} ({group.servers.length})
                    </h3>
                    {group.servers.map((item) => (
                      <button
                        key={item.name}
                        type="button"
                        className={styles.row}
                        onClick={() => setSelected(item.name)}
                      >
                        <span className={styles.rowName}>{mcpDisplayName(item.name)}</span>
                        <StatusPill status={item.status} />
                      </button>
                    ))}
                  </section>
                ))
              )}
            </div>
            {onManage ? (
              <footer className={styles.footer}>
                <button type="button" className={styles.linkButton} onClick={onManage}>
                  <Settings2 size={12} />
                  {t('claudeChat.mcpManage')}
                </button>
              </footer>
            ) : null}
          </>
        )}
      </div>
    </div>,
    document.body,
  )
}
