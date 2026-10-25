import { Check, Cpu, Loader2, Plus, Server, Settings2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import hermesLogoUrl from '../../assets/hermes-logo.png'
import { useT } from '../../lib/i18n'
import { hermesRemoteHome, type HermesSetupInfo, hermesSetupInfo } from '../../lib/tauri/claudeChat'
import { homeDirectory } from '../../lib/tauri/filesystem'
import { hermesMotorStatus, hermesResolveServer } from '../../lib/tauri/hermes'
import type { SubTab } from '../../lib/types'
import { ASSISTANT_CHAT_ID, useClaudeChatStore } from '../../stores/claudeChatStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { AgentInstallButton } from '../AgentInstall/AgentInstallButton'
import { ClaudeChatView } from '../ClaudeChatView'
import styles from './HermesAssistant.module.css'
import { HermesBadge, HermesHero } from './HermesHero'
import { HermesMotor } from './HermesMotor'
import { HermesPanel } from './HermesPanel'

const HERMES_ASSISTANT_TAB = ASSISTANT_CHAT_ID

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
 * A personal Hermes chat, outside any project: ask for anything and it runs on the motor (AI
 * provider and model) picked for it, here or on the server set up in the connect step.
 */
export function HermesAssistant() {
  const t = useT()
  const saved = useProjectsStore((s) => s.preferences.hermesAssistant)
  const host = useProjectsStore((s) => s.preferences.hermesSshHost?.trim() || '')
  const label = useProjectsStore((s) => s.preferences.hermesServerLabel?.trim() || '')
  const theme = useProjectsStore((s) => s.preferences.terminalTheme ?? s.preferences.uiTheme)
  const setPreferences = useProjectsStore((s) => s.setPreferences)
  const [home, setHome] = useState<string | null>(null)
  const [generation, setGeneration] = useState(0)
  const [setup, setSetup] = useState<HermesSetupInfo | null>(null)
  const [motorOpen, setMotorOpen] = useState(false)
  const [view, setView] = useState<'chat' | 'panel'>('chat')
  /** null while unknown; false when Hermes has no provider to run on yet. */
  const [hasMotor, setHasMotor] = useState<boolean | null>(null)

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

  const refreshMotor = useCallback(() => {
    if (needsSetup || setup === null) return
    void hermesMotorStatus(host || undefined)
      .then((status) => setHasMotor(Boolean(status.credentials.trim() || status.keys.trim())))
      .catch(() => setHasMotor(null))
  }, [host, needsSetup, setup])
  useEffect(refreshMotor, [refreshMotor])

  // The conversation and the chosen model outlive the view, so the next visit picks them up.
  const sessionId = useClaudeChatStore((s) => s.chats[HERMES_ASSISTANT_TAB]?.sessionId)
  const model = useClaudeChatStore((s) => s.chats[HERMES_ASSISTANT_TAB]?.modelChoice)
  useEffect(() => {
    const next = {
      sessionId: sessionId ?? saved?.sessionId,
      model: model && model !== 'default' ? model : saved?.model,
    }
    if (next.sessionId !== saved?.sessionId || next.model !== saved?.model) {
      setPreferences({ hermesAssistant: next })
    }
  }, [sessionId, model, saved?.sessionId, saved?.model, setPreferences])

  const tab = useMemo<SubTab | null>(
    () =>
      home
        ? {
            id: HERMES_ASSISTANT_TAB,
            type: 'hermes',
            name: 'Hermes',
            cwd: home,
            ptyId: null,
            view: 'chat',
            sessionId: saved?.sessionId,
            chat: saved?.model ? { model: saved.model } : undefined,
          }
        : null,
    // A new conversation remounts the chat; settings changes do not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [home, generation],
  )

  /** Ends the running chat; keepConversation resumes the same one (a motor was added). */
  const restart = async (keepConversation: boolean) => {
    await useClaudeChatStore.getState().dispose(HERMES_ASSISTANT_TAB)
    if (!keepConversation) setPreferences({ hermesAssistant: { model: saved?.model } })
    setGeneration((n) => n + 1)
  }

  // The location changed (here or in Agent accounts): start over on the new machine. Opening the
  // view is not a change, so a running conversation survives coming back to it.
  const lastHost = useRef(host)
  useEffect(() => {
    if (lastHost.current === host) return
    lastHost.current = host
    void restart(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host])

  return (
    <div className={styles.root}>
      <header className={styles.header}>
        <HermesBadge />
        <div className={styles.identity}>
          <img
            src={hermesLogoUrl}
            alt={t('hermesAssistant.title')}
            className={styles.headerLogo}
            draggable={false}
          />
          <span className={styles.where}>
            {host ? (
              <>
                <Server size={11} />
                {t('hermesAssistant.onHost', { host: label || host })}
              </>
            ) : (
              t('hermesAssistant.local')
            )}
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
        {needsSetup ? (
          <ConnectHermes onLocalInstalled={refreshSetup} />
        ) : view === 'panel' ? (
          <HermesPanel host={host || undefined} />
        ) : tab && setup ? (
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
      </div>
    </div>
  )
}
