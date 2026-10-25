import type { ReactNode } from 'react'

import styles from './HermesAssistant.module.css'

/** Her portrait in a gold disc over the text: Hermes' own opening screen. */
export function HermesHero({ title, hint }: { title?: string; hint?: ReactNode }) {
  return (
    <div className={styles.hero}>
      <span className={styles.heroAvatar} aria-hidden />
      {title ? <div className={styles.heroTitle}>{title}</div> : null}
      {hint ? <div className={styles.heroHint}>{hint}</div> : null}
    </div>
  )
}

/** The small round portrait used in headers. */
export function HermesBadge({ size = 30 }: { size?: number }) {
  return <span className={styles.badge} style={{ width: size, height: size }} aria-hidden />
}
