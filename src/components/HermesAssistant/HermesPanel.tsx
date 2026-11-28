import { ExternalLink, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

import { useT } from '../../lib/i18n'
import { openInBrowser } from '../../lib/tauri'
import { hermesDashboardOpen } from '../../lib/tauri/hermes'
import { useUiStore } from '../../stores/uiStore'
import { StateNotice } from '../ui/StateNotice'
import styles from './HermesAssistant.module.css'

/** The dashboard address per location, started once and shared by the warm-up and the panel. */
const opening = new Map<string, Promise<string>>()

/**
 * Starts the dashboard (and its SSH tunnel) ahead of time, so the Panel opens at once. A failed
 * start is forgotten, so the next try starts over.
 */
export function warmHermesDashboard(host: string | undefined): Promise<string> {
  const key = host ?? ''
  let pending = opening.get(key)
  if (!pending) {
    pending = hermesDashboardOpen(host)
    opening.set(key, pending)
    pending.catch(() => opening.delete(key))
  }
  return pending
}

/**
 * Hermes' own dashboard inside Athena: skills, MCP connections, tools, cron, sessions and keys.
 * It runs where Hermes runs and is reached through a local SSH tunnel when that is the VPS.
 */
export function HermesPanel({ host }: { host: string | undefined }) {
  const t = useT()
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)

  const open = useCallback(() => {
    setError(null)
    setUrl(null)
    warmHermesDashboard(host)
      .then(setUrl)
      .catch((cause: unknown) => setError(String(cause)))
  }, [host])

  const retry = () => {
    opening.delete(host ?? '')
    open()
  }

  useEffect(open, [open])

  if (error) {
    return (
      <StateNotice
        kind="error"
        title={t('hermesPanel.failed')}
        hint={error}
        onRetry={retry}
        action={{
          label: t('hermesAssistant.settings'),
          run: () => useUiStore.getState().openModal_('preferences', { category: 'agentAccounts' }),
        }}
      />
    )
  }
  if (!url) {
    return (
      <StateNotice kind="loading" title={t('hermesPanel.title')} hint={t('hermesPanel.opening')} />
    )
  }
  return (
    <div className={styles.panel}>
      <div className={styles.panelBar}>
        <span className={styles.motorNote}>{t('hermesPanel.note')}</span>
        <button
          type="button"
          className={styles.iconAction}
          title={t('hermesPanel.reload')}
          aria-label={t('hermesPanel.reload')}
          onClick={() => setReload((n) => n + 1)}
        >
          <RefreshCw size={13} />
        </button>
        <button
          type="button"
          className={styles.iconAction}
          title={t('hermesPanel.openBrowser')}
          aria-label={t('hermesPanel.openBrowser')}
          onClick={() => void openInBrowser(url)}
        >
          <ExternalLink size={13} />
        </button>
      </div>
      <iframe key={reload} className={styles.panelFrame} src={url} title={t('hermesPanel.title')} />
    </div>
  )
}
