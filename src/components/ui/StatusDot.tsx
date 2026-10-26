import { useT } from '../../lib/i18n'
import type { SessionStatus } from '../../lib/sessionStatus'
import styles from './StatusDot.module.css'

/** Yellow pulsing while an agent works, yellow ringed while it waits on you, green when done. */
export function StatusDot({
  status,
  className,
}: {
  status: Exclude<SessionStatus, null>
  className?: string
}) {
  const t = useT()
  const label =
    status === 'waiting'
      ? t('ui.terminal.waitingOnYou')
      : status === 'running'
        ? t('ui.terminal.working')
        : t('ui.terminal.responseReady')
  return (
    <span
      className={`${styles.dot} ${className ?? ''}`}
      data-status={status}
      role="img"
      aria-label={label}
      title={label}
    />
  )
}
