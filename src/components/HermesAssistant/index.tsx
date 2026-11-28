import { Check, Cpu, Loader2, Plus, Server, Settings2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import hermesLogoUrl from '../../assets/hermes-logo.png'
import { useT } from '../../lib/i18n'
import { hermesRemoteHome, type HermesSetupInfo, hermesSetupInfo } from '../../lib/tauri/claudeChat'
import { homeDirectory } from '../../lib/tauri/filesystem'
import {
  type HermesProfile,
  hermesMotorStatus,
  hermesProfiles,
  hermesResolveServer,
} from '../../lib/tauri/hermes'
import type { SubTab } from '../../lib/types'
import {
  hermesAgentChatId,
  hermesAgentOfChat,
  useClaudeChatStore,
} from '../../stores/claudeChatStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { AgentInstallButton } from '../AgentInstall/AgentInstallButton'
import { ClaudeChatView } from '../ClaudeChatView'
import { AgentAvatar, agentLabel, AgentSheet, deleteAgent, HermesAgentList } from './HermesAgents'
import styles from './HermesAssistant.module.css'
import { HermesBadge, HermesHero } from './HermesHero'
import { HermesMotor } from './HermesMotor'
import { HermesPanel, warmHermesDashboard } from './HermesPanel'

/** The main Hermes agent, shown until the server lists its profiles. */
const DEFAULT_PROFILE: HermesProfile = { name: 'default', model: '' }

/** First run: type the server where Hermes runs (its address), or install Hermes here. */
function ConnectHermes({ onLocalInstalled }: { onLocalInstalled: () => void }) {
  const t = useT()
  const setPreferences = useProjectsStore((s) => s.setPreferences)
  const [address, setAddress] = useState('')
  const [state, setState] = useState<{ busy: boolean; error: string | null }>({
    busy: false,
    error: null,
  })

  const connect = async () => {
    const typed = address.trim()
    if (!typed) return
    setState({ busy: true, error: null })
    try {
      // The address the person knows maps to the SSH alias (and key) that already reaches it.
      const target = await hermesResolveServer(typed)
      const home = await hermesRemoteHome(target)
      setPreferences({ hermesSshHost: target, hermesServerLabel: typed, hermesRemoteDir: home })
    } catch (cause) {
      setState({ busy: false, error: String(cause) })
    }
  }

  return (
    <div className={styles.setup}>
      <HermesHero
        title={t('hermesAssistant.connectTitle')}
        hint={t('hermesAssistant.connectHint')}
      />
      <div className={styles.setupCard}>
        <div className={styles.setupStep}>
          <span className={styles.stepNumber}>1</span>
          <div className={styles.stepBody}>
            <span className={styles.stepTitle}>{t('hermesAssistant.stepServer')}</span>
            <div className={styles.connectRow}>
              <input
                className={styles.hostInput}
                value={address}
                spellCheck={false}
                autoFocus
                placeholder="hermes.kondogardenal.shop"
                onChange={(event) => setAddress(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void connect()
                }}
              />
              <button
                type="button"
                className={styles.primary}
                disabled={!address.trim() || state.busy}
                onClick={() => void connect()}
              >
                {state.busy ? <Loader2 size={13} className={styles.spin} /> : <Check size={13} />}
                {t('hermesAssistant.connect')}
              </button>
            </div>
            <span className={styles.motorNote}>{t('hermesAssistant.serverNote')}</span>
            {state.error ? <p className={styles.setupError}>{state.error}</p> : null}
          </div>
        </div>
        <div className={styles.setupStep}>
          <span className={styles.stepNumber}>2</span>
          <div className={styles.stepBody}>
            <span className={styles.stepTitle}>{t('hermesAssistant.stepMotor')}</span>
            <span className={styles.stepHint}>{t('hermesAssistant.stepMotorHint')}</span>
          </div>
        </div>
        <div className={styles.setupLocal}>
          <span>{t('hermesAssistant.orLocal')}</span>
          <AgentInstallButton
            agent="hermes"
            label={t('agentAccounts.install')}
            onInstalled={onLocalInstalled}
          />
        </div>
      </div>
    </div>
  )
}

/**
 * Hermes, outside any project: a team of agents (Hermes profiles), each with its own chat, model,
 * memory and skills, here or on the server set up in the connect step. The list on the side shows
 * which ones are working; several can work at once.
 */
export function HermesAssistant() {
  const t = useT()
  const saved = useProjectsStore((s) => s.preferences.hermesAssistant)
  const agents = useProjectsStore((s) => s.preferences.hermesAgents)
  const chosen = useProjectsStore((s) => s.preferences.hermesActiveAgent || 'default')
  const host = useProjectsStore((s) => s.preferences.hermesSshHost?.trim() || '')
  const label = useProjectsStore((s) => s.preferences.hermesServerLabel?.trim() || '')
  const theme = useProjectsStore((s) => s.preferences.terminalTheme ?? s.preferences.uiTheme)
  const setPreferences = useProjectsStore((s) => s.setPreferences)
  const [home, setHome] = useState<string | null>(null)
  const [generation, setGeneration] = useState(0)
  const [setup, setSetup] = useState<HermesSetupInfo | null>(null)
  const [motorOpen, setMotorOpen] = useState(false)
  const [view, setView] = useState<'chat' | 'panel'>('chat')
  // Once opened, the Panel stays loaded behind the chat, so going back to it is instant.
  const [panelLoaded, setPanelLoaded] = useState(false)
  useEffect(() => {
    if (view === 'panel') setPanelLoaded(true)
  }, [view])
  /** null while unknown; false when Hermes has no provider to run on yet. */
  const [hasMotor, setHasMotor] = useState<boolean | null>(null)
  const [profiles, setProfiles] = useState<HermesProfile[]>([DEFAULT_PROFILE])
  const [profilesState, setProfilesState] = useState<{ loading: boolean; error: string | null }>({
    loading: false,
    error: null,
  })
  const [sheet, setSheet] = useState<{ editing: HermesProfile | null } | null>(null)
  const [unread, setUnread] = useState<ReadonlySet<string>>(() => new Set())

  useEffect(() => {
    void homeDirectory().then((dir) => setHome(dir ?? '/'))
  }, [])

  const refreshSetup = () => {
    void hermesSetupInfo()
      .then(setSetup)
      .catch(() => setSetup({ localInstalled: true, sshHosts: [] }))
  }
  useEffect(refreshSetup, [])

  const needsSetup = !host && setup !== null && !setup.localInstalled

  const refreshProfiles = useCallback(() => {
    if (needsSetup || setup === null) return
    setProfilesState({ loading: true, error: null })
    hermesProfiles(host || undefined)
      .then((list) => {
        setProfiles(list.length ? list : [DEFAULT_PROFILE])
        setProfilesState({ loading: false, error: null })
      })
      .catch((cause: unknown) => setProfilesState({ loading: false, error: String(cause) }))
  }, [host, needsSetup, setup])
  useEffect(refreshProfiles, [refreshProfiles])

  // An agent deleted elsewhere falls back to the main one once the list is known.
  const active = profiles.some((profile) => profile.name === chosen) ? chosen : 'default'
  const chatId = hermesAgentChatId(active)
  const activeProfile = profiles.find((profile) => profile.name === active) ?? DEFAULT_PROFILE
  const activePrefs = agents?.[active]

  // Start the dashboard and its tunnel quietly a moment after the view opens, so the Panel is
  // ready by the time it is clicked. Errors show only when the Panel is opened.
  useEffect(() => {
    if (needsSetup || setup === null) return
    const timer = window.setTimeout(() => {
      void warmHermesDashboard(host || undefined).catch(() => undefined)
    }, 1500)
    return () => window.clearTimeout(timer)
  }, [host, needsSetup, setup])

  const refreshMotor = useCallback(() => {
    if (needsSetup || setup === null) return
    void hermesMotorStatus(host || undefined)
      .then((status) => setHasMotor(Boolean(status.credentials.trim() || status.keys.trim())))
      .catch(() => setHasMotor(null))
  }, [host, needsSetup, setup])
  useEffect(refreshMotor, [refreshMotor])

  // An agent that finishes while another one is on screen is marked unread until opened.
  useEffect(() => {
    const busy = new Map<string, boolean>()
    return useClaudeChatStore.subscribe((state) => {
      for (const [id, chat] of Object.entries(state.chats)) {
        const agent = hermesAgentOfChat(id)
        if (agent === null) continue
        const was = busy.get(agent) ?? false
        busy.set(agent, chat.busy)
        const current = useProjectsStore.getState().preferences.hermesActiveAgent || 'default'
        if (was && !chat.busy && agent !== current) {
          setUnread((set) => (set.has(agent) ? set : new Set(set).add(agent)))
        }
      }
    })
  }, [])

  // The conversation and the chosen model outlive the view, so the next visit picks them up.
  const sessionId = useClaudeChatStore((s) => s.chats[chatId]?.sessionId)
  const model = useClaudeChatStore((s) => s.chats[chatId]?.modelChoice)
  const remembered = active === 'default' ? saved : activePrefs
  useEffect(() => {
    const next = {
      sessionId: sessionId ?? remembered?.sessionId,
      model: model && model !== 'default' ? model : remembered?.model,
    }
    if (next.sessionId === remembered?.sessionId && next.model === remembered?.model) return
    if (active === 'default') {
      setPreferences({ hermesAssistant: next })
      return
    }
    const all = useProjectsStore.getState().preferences.hermesAgents ?? {}
    setPreferences({ hermesAgents: { ...all, [active]: { ...all[active], ...next } } })
  }, [active, sessionId, model, remembered?.sessionId, remembered?.model, setPreferences])

  const tab = useMemo<SubTab | null>(
    () =>
      home
        ? {
            id: chatId,
            type: 'hermes',
            name: active === 'default' ? 'Hermes' : agentLabel(activeProfile, activePrefs),
            cwd: home,
            ptyId: null,
            view: 'chat',
            sessionId: remembered?.sessionId,
            hermesProfile: active === 'default' ? undefined : active,
            chat: remembered?.model ? { model: remembered.model } : undefined,
          }
        : null,
    // A new conversation or another agent remounts the chat; settings changes do not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [home, generation, chatId],
  )

  const forget = (agent: string) => {
    if (agent === 'default') {
      setPreferences({ hermesAssistant: { model: saved?.model } })
      return
    }
    const all = useProjectsStore.getState().preferences.hermesAgents ?? {}
    setPreferences({
      hermesAgents: { ...all, [agent]: { ...all[agent], sessionId: undefined } },
    })
  }

  /** Ends the running chat; keepConversation resumes the same one (a motor was added). */
  const restart = async (keepConversation: boolean) => {
    await useClaudeChatStore.getState().dispose(chatId)
    if (!keepConversation) forget(active)
    setGeneration((n) => n + 1)
  }

  const select = (agent: string) => {
    setPreferences({ hermesActiveAgent: agent })
    setView('chat')
    setUnread((set) => {
      if (!set.has(agent)) return set
      const next = new Set(set)
      next.delete(agent)
      return next
    })
  }

  const remove = async (profile: HermesProfile) => {
    const name = agentLabel(profile, agents?.[profile.name])
    if (!window.confirm(t('hermesAgents.deleteConfirm', { name }))) return
    try {
      await deleteAgent(host || undefined, profile.name)
      refreshProfiles()
    } catch (cause) {
      setProfilesState({ loading: false, error: String(cause) })
    }
  }

  // The location changed (here or in Agent accounts): start over on the new machine. Opening the
  // view is not a change, so a running conversation survives coming back to it.
  const lastHost = useRef(host)
  useEffect(() => {
    if (lastHost.current === host) return
    lastHost.current = host
    const store = useClaudeChatStore.getState()
    for (const id of Object.keys(store.chats)) {
      if (hermesAgentOfChat(id) !== null) void store.dispose(id)
    }
    forget('default')
    setPreferences({ hermesActiveAgent: 'default' })
    setGeneration((n) => n + 1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host])

  return (
    <div className={styles.root}>
      <header className={styles.header}>
        {active === 'default' ? (
          <HermesBadge />
        ) : (
          <AgentAvatar
            label={agentLabel(activeProfile, activePrefs)}
            prefs={activePrefs}
            size={34}
          />
        )}
        <div className={styles.identity}>
          {active === 'default' ? (
            <img
              src={hermesLogoUrl}
              alt={t('hermesAssistant.title')}
              className={styles.headerLogo}
              draggable={false}
            />
          ) : (
            <span className={styles.agentHeaderName}>{agentLabel(activeProfile, activePrefs)}</span>
          )}
          <span className={styles.where}>
            {host ? (
              <>
                <Server size={11} />
                {t('hermesAssistant.onHost', { host: label || host })}
              </>
            ) : (
              t('hermesAssistant.local')
            )}
            {activeProfile.model ? ` · ${activeProfile.model}` : ''}
          </span>
        </div>
        {!needsSetup ? (
          <div className={styles.viewTabs} role="tablist" aria-label={t('hermesPanel.views')}>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'chat'}
              data-active={view === 'chat'}
              onClick={() => setView('chat')}
            >
              {t('hermesPanel.chat')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'panel'}
              data-active={view === 'panel'}
              onClick={() => setView('panel')}
            >
              {t('hermesPanel.panel')}
            </button>
          </div>
        ) : null}
        <div className={styles.actions}>
          {!needsSetup ? (
            <>
              <button type="button" className={styles.action} onClick={() => setMotorOpen(true)}>
                <Cpu size={13} />
                {t('hermesMotor.button')}
              </button>
              <button type="button" className={styles.action} onClick={() => void restart(false)}>
                <Plus size={13} />
                {t('hermesAssistant.newConversation')}
              </button>
            </>
          ) : null}
          <button
            type="button"
            className={styles.iconAction}
            title={t('hermesAssistant.settings')}
            aria-label={t('hermesAssistant.settings')}
            onClick={() =>
              useUiStore.getState().openModal_('preferences', { category: 'agentAccounts' })
            }
          >
            <Settings2 size={14} />
          </button>
        </div>
      </header>
      {!needsSetup && hasMotor === false && !motorOpen ? (
        <div className={styles.motorBanner} role="status">
          <span>{t('hermesMotor.missing')}</span>
          <button type="button" className={styles.primary} onClick={() => setMotorOpen(true)}>
            <Cpu size={13} />
            {t('hermesMotor.configure')}
          </button>
        </div>
      ) : null}
      <div className={styles.workspace}>
        {!needsSetup ? (
          <HermesAgentList
            profiles={profiles}
            loading={profilesState.loading}
            error={profilesState.error}
            active={active}
            unread={unread}
            onSelect={select}
            onCreate={() => setSheet({ editing: null })}
            onEdit={(profile) => setSheet({ editing: profile })}
            onDelete={(profile) => void remove(profile)}
            onRefresh={refreshProfiles}
          />
        ) : null}
        <div className={styles.chat}>
          {motorOpen ? (
            <div className={styles.motorOverlay}>
              <HermesMotor
                host={host || undefined}
                onClose={() => setMotorOpen(false)}
                onConfigured={() => {
                  setHasMotor(true)
                  refreshMotor()
                  void restart(true)
                }}
              />
            </div>
          ) : null}
          {!needsSetup && panelLoaded ? (
            <div className={styles.panelHost} hidden={view !== 'panel'}>
              <HermesPanel key={host} host={host || undefined} />
            </div>
          ) : null}
          {needsSetup ? (
            <ConnectHermes onLocalInstalled={refreshSetup} />
          ) : view === 'panel' ? null : tab && setup ? (
            <ClaudeChatView
              key={`${tab.id}-${generation}`}
              projectId=""
              terminalId=""
              tab={tab}
              cwd={tab.cwd}
              extraArgs={[]}
              terminalTheme={theme}
              onTurnComplete={() => undefined}
            />
          ) : null}
          {sheet ? (
            <AgentSheet
              host={host || undefined}
              editing={sheet.editing}
              taken={profiles.map((profile) => profile.name)}
              onClose={() => setSheet(null)}
              onSaved={(name) => {
                setSheet(null)
                refreshProfiles()
                select(name)
              }}
            />
          ) : null}
        </div>
      </div>
    </div>
  )
}
