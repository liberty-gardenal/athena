import { ExternalLink, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

import { useT } from '../../lib/i18n'
import { openInBrowser } from '../../lib/tauri'
import { hermesDashboardOpen } from '../../lib/tauri/hermes'
import { useUiStore } from '../../stores/uiStore'
import { StateNotice } from '../ui/StateNotice'
import styles from './HermesAssistant.module.css'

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
    hermesDashboardOpen(host)
      .then(setUrl)
      .catch((cause: unknown) => setError(String(cause)))
  }, [host])

  useEffect(open, [open])

  if (error) {
    return (
      <StateNotice
        kind="error"
        title={t('hermesPanel.failed')}
        hint={error}
        onRetry={open}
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
