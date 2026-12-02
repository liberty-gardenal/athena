import { LoaderCircle } from 'lucide-react'
import { useEffect, useState } from 'react'

import { useT } from '../../lib/i18n'
import styles from './agentActions.module.css'

/** `m:ss` since the install started. */
export function installElapsed(startedAt: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/**
 * What a running install shows besides its log: how long it has been going, how long it usually
 * takes and when it gives up, so a slow installer does not read as a frozen one.
 */
export function InstallProgress({ startedAt }: { startedAt: number | null }) {
  const t = useT()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return (
    <div className={styles.progress} role="status">
      <LoaderCircle size={13} className={styles.essentialsSpin} aria-hidden="true" />
      <span>{t('agentInstall.progress', { elapsed: installElapsed(startedAt ?? now, now) })}</span>
    </div>
  )
}
