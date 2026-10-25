import { ExternalLink, KeyRound, Loader2, LogIn, X } from 'lucide-react'
import { useEffect, useState } from 'react'

import { stripInstallLogAnsi } from '../../lib/agentInstall'
import { useT } from '../../lib/i18n'
import { openInBrowser } from '../../lib/tauri'
import {
  type HermesKeyProvider,
  hermesMotorCancel,
  hermesMotorInput,
  hermesMotorLogin,
  hermesMotorSetKey,
  type HermesOAuthProvider,
  listenHermesMotor,
} from '../../lib/tauri/hermes'
import styles from './HermesAssistant.module.css'

/** Subscriptions people usually already pay for come first. */
const SIGN_INS: { id: HermesOAuthProvider; name: string }[] = [
  { id: 'anthropic', name: 'Claude' },
  { id: 'openai-codex', name: 'ChatGPT' },
  { id: 'xai-oauth', name: 'Grok' },
  { id: 'nous', name: 'Nous Portal' },
  { id: 'openrouter', name: 'OpenRouter' },
]

const KEYS: { id: HermesKeyProvider; name: string }[] = [
  { id: 'openrouter', name: 'OpenRouter' },
  { id: 'anthropic', name: 'Anthropic' },
  { id: 'openai', name: 'OpenAI' },
  { id: 'groq', name: 'Groq' },
  { id: 'gemini', name: 'Google Gemini' },
  { id: 'xai', name: 'xAI' },
  { id: 'mistral', name: 'Mistral' },
  { id: 'deepinfra', name: 'DeepInfra' },
  { id: 'kimi', name: 'Kimi' },
]

const URL_PATTERN = /https?:\/\/[^\s"'<>]+/
/** Device codes such as `ABCD-1234`, shown for the person to type on the provider's page. */
const CODE_PATTERN = /\b[A-Z0-9]{4,}-[A-Z0-9]{4,}\b/

/** What the sign-in printed so far: its lines, the newest link and any device code. */
export function readSignIn(raw: string): { lines: string[]; link?: string; code?: string } {
  const output = stripInstallLogAnsi(raw)
  const lines = output
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  // The newest link wins: a retried sign-in prints a new one with a new `state`.
  const link = (output.match(new RegExp(URL_PATTERN.source, 'g')) ?? []).at(-1)
  return { lines, link, code: CODE_PATTERN.exec(output)?.[0] }
}

/**
 * Gives Hermes a motor (the AI provider it runs on): a subscription sign-in, or an API key. Both
 * run where Hermes runs, so a remote Hermes gets them on the server.
 */
export function HermesMotor({
  host,
  onClose,
  onConfigured,
}: {
  host: string | undefined
  onClose: () => void
  /** A motor was added; the chat restarts so the new models show up. */
  onConfigured: () => void
}) {
  const t = useT()
  const [signingIn, setSigningIn] = useState<HermesOAuthProvider | null>(null)
  /** The sign-in's output exactly as it arrived; links and codes are read from the whole text. */
  const [raw, setRaw] = useState('')
  const [answer, setAnswer] = useState('')
  const [keyProvider, setKeyProvider] = useState<HermesKeyProvider>('openrouter')
  const [key, setKey] = useState('')
  const [savingKey, setSavingKey] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    if (!signingIn) return
    let off: (() => void) | undefined
    void listenHermesMotor((chunk) => {
      setRaw((current) => (current + chunk).slice(-40_000))
    }).then((unlisten) => (off = unlisten))
    return () => off?.()
  }, [signingIn])

  const signIn = async (provider: HermesOAuthProvider) => {
    setMessage(null)
    setRaw('')
    setSigningIn(provider)
    try {
      const ok = await hermesMotorLogin(host, provider)
      setMessage(
        ok ? { ok, text: t('hermesMotor.signedIn') } : { ok, text: t('hermesMotor.signInFailed') },
      )
      if (ok) onConfigured()
    } catch (cause) {
      setMessage({ ok: false, text: String(cause) })
    } finally {
      setSigningIn(null)
    }
  }

  const saveKey = async () => {
    setMessage(null)
    setSavingKey(true)
    try {
      await hermesMotorSetKey(host, keyProvider, key)
      setKey('')
      setMessage({ ok: true, text: t('hermesMotor.keySaved') })
      onConfigured()
    } catch (cause) {
      setMessage({ ok: false, text: String(cause) })
    } finally {
      setSavingKey(false)
    }
  }

  const { lines, link, code } = readSignIn(raw)

  return (
    <div className={styles.motor} role="dialog" aria-label={t('hermesMotor.title')}>
      <div className={styles.motorHead}>
        <span className={styles.motorTitle}>{t('hermesMotor.title')}</span>
        <button
          type="button"
          className={styles.iconAction}
          onClick={() => {
            if (signingIn) void hermesMotorCancel()
            onClose()
          }}
          aria-label={t('common.close')}
        >
          <X size={14} />
        </button>
      </div>
      <p className={styles.stepHint}>{t('hermesMotor.intro')}</p>

      <div className={styles.motorSection}>
        <span className={styles.stepTitle}>
          <LogIn size={13} /> {t('hermesMotor.subscription')}
        </span>
        <div className={styles.hosts}>
          {SIGN_INS.map((provider) => (
            <button
              key={provider.id}
              type="button"
              className={styles.hostChip}
              data-active={signingIn === provider.id}
              disabled={signingIn !== null}
              onClick={() => void signIn(provider.id)}
            >
              {signingIn === provider.id ? <Loader2 size={11} className={styles.spin} /> : null}
              {provider.name}
            </button>
          ))}
        </div>
        {signingIn ? (
          <div className={styles.motorLogin}>
            <span className={styles.stepHint}>{t('hermesMotor.signingIn')}</span>
            {code ? (
              <div className={styles.motorCode}>
                <span>{t('agentAccounts.code')}</span>
                <strong>{code}</strong>
              </div>
            ) : null}
            {link ? (
              <button
                type="button"
                className={styles.motorLink}
                onClick={() => void openInBrowser(link)}
              >
                <ExternalLink size={12} />
                {t('agentAccounts.openLink')}
              </button>
            ) : null}
            {link ? <span className={styles.motorNote}>{t('hermesMotor.pasteWhole')}</span> : null}
            {lines.length ? (
              <pre className={styles.motorLog}>{lines.slice(-10).join('\n')}</pre>
            ) : null}
            <div className={styles.connectRow}>
              <input
                className={styles.hostInput}
                value={answer}
                spellCheck={false}
                placeholder={t('hermesMotor.answerPlaceholder')}
                onChange={(event) => setAnswer(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && answer.trim()) {
                    void hermesMotorInput(answer.trim())
                    setAnswer('')
                  }
                }}
              />
              <button
                type="button"
                className={styles.action}
                disabled={!answer.trim()}
                onClick={() => {
                  void hermesMotorInput(answer.trim())
                  setAnswer('')
                }}
              >
                {t('hermesMotor.send')}
              </button>
              <button
                type="button"
                className={styles.action}
                onClick={() => void hermesMotorCancel()}
              >
                {t('common.cancel')}
              </button>
            </div>
          </div>
        ) : null}
      </div>

      <div className={styles.motorSection}>
        <span className={styles.stepTitle}>
          <KeyRound size={13} /> {t('hermesMotor.apiKey')}
        </span>
        <div className={styles.connectRow}>
          <select
            className={styles.motorSelect}
            value={keyProvider}
            onChange={(event) => setKeyProvider(event.target.value as HermesKeyProvider)}
            aria-label={t('hermesMotor.provider')}
          >
            {KEYS.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name}
              </option>
            ))}
          </select>
          <input
            className={styles.hostInput}
            type="password"
            value={key}
            autoComplete="off"
            spellCheck={false}
            placeholder={t('hermesMotor.keyPlaceholder')}
            onChange={(event) => setKey(event.target.value)}
          />
          <button
            type="button"
            className={styles.primary}
            disabled={key.trim().length < 8 || savingKey || signingIn !== null}
            onClick={() => void saveKey()}
          >
            {savingKey ? <Loader2 size={13} className={styles.spin} /> : null}
            {t('hermesMotor.save')}
          </button>
        </div>
        <span className={styles.motorNote}>{t('hermesMotor.keyNote')}</span>
      </div>

      {message ? (
        <p className={message.ok ? styles.motorOk : styles.setupError}>{message.text}</p>
      ) : null}
    </div>
  )
}
