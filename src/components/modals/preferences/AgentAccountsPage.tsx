import { Check, ExternalLink, Loader2, LogIn, LogOut, RefreshCw, Server } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

import { stripInstallLogAnsi } from '../../../lib/agentInstall'
import { type MessageKey, useT } from '../../../lib/i18n'
import {
  agentAuthCancel,
  agentAuthLogin,
  agentAuthLogout,
  type AgentAuthStatus,
  agentAuthStatus,
  type AuthAgent,
  listenAgentAuth,
  openInBrowser,
} from '../../../lib/tauri'
import { hermesRemoteHome } from '../../../lib/tauri/claudeChat'
import { hermesResolveServer } from '../../../lib/tauri/hermes'
import { useProjectsStore } from '../../../stores/projectsStore'
import { useUiStore } from '../../../stores/uiStore'
import { AgentInstallButton } from '../../AgentInstall/AgentInstallButton'
import { AgentIcon } from '../../icons/AgentIcons'
import { ClaudeAccountsMenu } from '../../TitleBar/ClaudeAccountsMenu'
import controls from '../controls.module.css'
import styles from './AgentAccountsPage.module.css'
import { SettingsSection } from './primitives'

const AGENTS: { id: AuthAgent; name: string }[] = [
  { id: 'codex', name: 'Codex' },
  { id: 'kimi', name: 'Kimi' },
  { id: 'grok', name: 'Grok Build' },
  { id: 'antigravity', name: 'Antigravity' },
]

const URL_PATTERN = /https?:\/\/[^\s"'<>]+/
/** Device codes such as `ABCD-1234`, printed for the person to type in the browser. */
const CODE_PATTERN = /\b[A-Z0-9]{4,}-[A-Z0-9]{4,}\b/

function statusKey(status: AgentAuthStatus | undefined): MessageKey {
  if (!status) return 'agentAccounts.checking'
  if (!status.installed) return 'agentAccounts.notInstalled'
  if (!status.runnable) return 'agentAccounts.incompatible'
  if (status.expired) return 'agentAccounts.expired'
  if (status.loggedIn === true) return 'agentAccounts.connected'
  if (status.loggedIn === false) return 'agentAccounts.disconnected'
  return 'agentAccounts.unknown'
}

function statusTone(status: AgentAuthStatus | undefined): string {
  if (!status) return 'idle'
  if (!status.installed) return 'idle'
  if (!status.runnable) return 'error'
  return status.loggedIn ? 'ok' : 'warn'
}

function AgentRow({
  agent,
  name,
  status,
  onChanged,
}: {
  agent: AuthAgent
  name: string
  status: AgentAuthStatus | undefined
  onChanged: () => void
}) {
  const t = useT()
  const [busy, setBusy] = useState<'login' | 'logout' | null>(null)
  const [lines, setLines] = useState<string[]>([])
  const [region, setRegion] = useState('global')
  const [error, setError] = useState<string | null>(null)
  const theme = useProjectsStore((s) => s.preferences.uiTheme)

  useEffect(() => {
    if (busy !== 'login') return
    let off: (() => void) | undefined
    void listenAgentAuth(agent, (line) => {
      const clean = stripInstallLogAnsi(line).trim()
      if (clean) setLines((current) => [...current.slice(-40), clean])
    }).then((unlisten) => (off = unlisten))
    return () => off?.()
  }, [busy, agent])

  const login = async () => {
    setError(null)
    setLines([])
    setBusy('login')
    try {
      const ok = await agentAuthLogin(agent, agent === 'kimi' ? region : undefined)
      if (!ok) setError(t('agentAccounts.loginFailed'))
    } catch (cause) {
      setError(String(cause))
    } finally {
      setBusy(null)
      onChanged()
    }
  }

  const logout = async () => {
    setError(null)
    setBusy('logout')
    try {
      await agentAuthLogout(agent)
    } catch (cause) {
      setError(String(cause))
    } finally {
      setBusy(null)
      onChanged()
    }
  }

  const output = lines.join('\n')
  const link = URL_PATTERN.exec(output)?.[0]
  const code = CODE_PATTERN.exec(output)?.[0]

  return (
    <div className={styles.row}>
      <div className={styles.head}>
        <AgentIcon type={agent} size={22} theme={theme} />
        <div className={styles.identity}>
          <span className={styles.name}>{name}</span>
          <span className={styles.status} data-tone={statusTone(status)}>
            <span className={styles.dot} aria-hidden />
            {t(statusKey(status))}
          </span>
        </div>
        <div className={styles.actions}>
          {status && !status.installed ? (
            <AgentInstallButton
              agent={agent}
              label={t('agentAccounts.install')}
              onInstalled={onChanged}
            />
          ) : null}
          {status?.canLogin && agent === 'kimi' && busy === null ? (
            <select
              className={styles.select}
              value={region}
              onChange={(event) => setRegion(event.target.value)}
              aria-label={t('agentAccounts.region')}
            >
              <option value="global">kimi.ai</option>
              <option value="mainland-cn">kimi.com</option>
            </select>
          ) : null}
          {status?.canLogin && busy === null ? (
            <button
              type="button"
              className={`${controls.btn} ${controls.btnSm} ${status.loggedIn ? '' : controls.btnPrimary}`}
              onClick={() => void login()}
            >
              <LogIn size={12} />
              {status.loggedIn ? t('agentAccounts.loginAgain') : t('agentAccounts.login')}
            </button>
          ) : null}
          {status?.canLogout && busy === null ? (
            <button
              type="button"
              className={`${controls.btn} ${controls.btnSm}`}
              onClick={() => void logout()}
            >
              <LogOut size={12} />
              {t('agentAccounts.logout')}
            </button>
          ) : null}
          {busy ? <Loader2 size={14} className={styles.spin} /> : null}
          {busy === 'login' ? (
            <button
              type="button"
              className={`${controls.btn} ${controls.btnSm}`}
              onClick={() => void agentAuthCancel(agent)}
            >
              {t('common.cancel')}
            </button>
          ) : null}
        </div>
      </div>

      {status && !status.runnable && status.installed ? (
        <p className={styles.note}>
          {agent === 'antigravity'
            ? t('agentAccounts.antigravityIncompatible')
            : t('agentAccounts.incompatibleNote')}
        </p>
      ) : null}
      {status?.runnable && !status.canLogin && status.installed ? (
        <p className={styles.note}>{t('agentAccounts.loginInApp')}</p>
      ) : null}

      {busy === 'login' ? (
        <div className={styles.login}>
          <p className={styles.note}>{t('agentAccounts.loginRunning')}</p>
          {code ? (
            <div className={styles.code}>
              <span>{t('agentAccounts.code')}</span>
              <strong>{code}</strong>
            </div>
          ) : null}
          {link ? (
            <button type="button" className={styles.link} onClick={() => void openInBrowser(link)}>
              <ExternalLink size={12} />
              {t('agentAccounts.openLink')}
            </button>
          ) : null}
          {lines.length ? <pre className={styles.log}>{lines.slice(-8).join('\n')}</pre> : null}
        </div>
      ) : null}
      {error ? <p className={styles.error}>{error}</p> : null}
    </div>
  )
}

/** Where Hermes chats run: here, or on a server reached with an SSH host alias. */
function HermesLocation() {
  const t = useT()
  const host = useProjectsStore((s) => s.preferences.hermesSshHost ?? '')
  const label = useProjectsStore((s) => s.preferences.hermesServerLabel ?? '')
  const dir = useProjectsStore((s) => s.preferences.hermesRemoteDir ?? '')
  const theme = useProjectsStore((s) => s.preferences.uiTheme)
  const setPreferences = useProjectsStore((s) => s.setPreferences)
  const [remote, setRemote] = useState(host.trim() !== '')
  const [draftHost, setDraftHost] = useState(label || host)
  const [draftDir, setDraftDir] = useState(dir)
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null)
  const [checking, setChecking] = useState(false)

  /** Saves the place; a typed server address is mapped to the SSH alias that reaches it. */
  const save = async (nextRemote: boolean, nextHost = draftHost, nextDir = draftDir) => {
    if (!nextRemote) {
      setPreferences({ hermesSshHost: '', hermesServerLabel: '', hermesRemoteDir: '' })
      return ''
    }
    const typed = nextHost.trim()
    const target = typed ? await hermesResolveServer(typed).catch(() => typed) : ''
    setPreferences({
      hermesSshHost: target,
      hermesServerLabel: typed,
      hermesRemoteDir: nextDir.trim(),
    })
    return target
  }

  const test = async () => {
    setChecking(true)
    setCheck(null)
    try {
      const target = await save(true)
      const home = await hermesRemoteHome(target)
      setCheck({ ok: true, text: t('agentAccounts.hermesReached', { home }) })
    } catch (cause) {
      setCheck({ ok: false, text: String(cause) })
    } finally {
      setChecking(false)
    }
  }

  return (
    <div className={styles.row}>
      <div className={styles.head}>
        <AgentIcon type="hermes" size={22} theme={theme} />
        <div className={styles.identity}>
          <span className={styles.name}>Hermes</span>
          <span className={styles.status} data-tone={remote && host ? 'ok' : 'idle'}>
            <span className={styles.dot} aria-hidden />
            {remote && host
              ? t('agentAccounts.hermesOnHost', { host: label || host })
              : t('agentAccounts.hermesLocal')}
          </span>
        </div>
        <div className={styles.actions}>
          <div
            className={styles.segmented}
            role="radiogroup"
            aria-label={t('agentAccounts.hermesWhere')}
          >
            <button
              type="button"
              role="radio"
              aria-checked={!remote}
              data-active={!remote}
              onClick={() => {
                setRemote(false)
                void save(false)
              }}
            >
              {t('agentAccounts.hermesThisMac')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={remote}
              data-active={remote}
              onClick={() => setRemote(true)}
            >
              <Server size={12} />
              {t('agentAccounts.hermesVps')}
            </button>
          </div>
          {!remote ? (
            <AgentInstallButton agent="hermes" label={t('agentAccounts.install')} />
          ) : null}
        </div>
      </div>
      {remote ? (
        <div className={styles.remoteForm}>
          <label className={styles.field}>
            <span>{t('agentAccounts.hermesHost')}</span>
            <input
              className={styles.input}
              value={draftHost}
              placeholder="hermes.kondogardenal.shop"
              spellCheck={false}
              onChange={(event) => setDraftHost(event.target.value)}
              onBlur={() => void save(true)}
            />
          </label>
          <label className={styles.field}>
            <span>{t('agentAccounts.hermesFolder')}</span>
            <input
              className={styles.input}
              value={draftDir}
              placeholder={t('agentAccounts.hermesFolderPlaceholder')}
              spellCheck={false}
              onChange={(event) => setDraftDir(event.target.value)}
              onBlur={() => void save(true)}
            />
          </label>
          <button
            type="button"
            className={`${controls.btn} ${controls.btnSm}`}
            disabled={!draftHost.trim() || checking}
            onClick={() => void test()}
          >
            {checking ? <Loader2 size={12} className={styles.spin} /> : <Check size={12} />}
            {t('agentAccounts.hermesTest')}
          </button>
        </div>
      ) : null}
      {remote ? <p className={styles.note}>{t('agentAccounts.hermesRemoteNote')}</p> : null}
      {check ? <p className={check.ok ? styles.note : styles.error}>{check.text}</p> : null}
    </div>
  )
}

export function AgentAccountsPage() {
  const t = useT()
  const openModal = useUiStore((s) => s.openModal_)
  const [statuses, setStatuses] = useState<Partial<Record<AuthAgent, AgentAuthStatus>>>({})
  const [refreshing, setRefreshing] = useState(false)

  const refresh = useCallback(async () => {
    setRefreshing(true)
    try {
      const list = await agentAuthStatus(AGENTS.map((agent) => agent.id))
      setStatuses(Object.fromEntries((Array.isArray(list) ? list : []).map((s) => [s.agent, s])))
    } finally {
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  return (
    <>
      <SettingsSection
        id="claude-accounts"
        title={t('agentAccounts.claudeTitle')}
        description={t('agentAccounts.claudeDesc')}
      >
        <ClaudeAccountsMenu
          open
          inline
          onClose={() => undefined}
          onOpenDetails={() => openModal('aiUsage')}
        />
      </SettingsSection>

      <SettingsSection
        id="hermes-location"
        title={t('agentAccounts.hermesTitle')}
        description={t('agentAccounts.hermesDesc')}
      >
        <HermesLocation />
      </SettingsSection>

      <SettingsSection
        id="agent-logins"
        title={t('agentAccounts.othersTitle')}
        description={t('agentAccounts.othersDesc')}
      >
        <div className={styles.list}>
          {AGENTS.map((agent) => (
            <AgentRow
              key={agent.id}
              agent={agent.id}
              name={agent.name}
              status={statuses[agent.id]}
              onChanged={() => void refresh()}
            />
          ))}
        </div>
        <button
          type="button"
          className={`${controls.btn} ${controls.btnSm} ${styles.refresh}`}
          onClick={() => void refresh()}
          disabled={refreshing}
        >
          <RefreshCw size={12} className={refreshing ? styles.spin : undefined} />
          {t('agentAccounts.refresh')}
        </button>
      </SettingsSection>
    </>
  )
}
