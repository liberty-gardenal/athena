import { Check, Users } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { COUSIN_IDS, COUSIN_NAMES, type CousinId, installedCousins } from '../../lib/cousins'
import { useT } from '../../lib/i18n'
import styles from './ClaudeChatView.module.css'

/** The composer chip that connects cousin agents (Codex, Kimi, Antigravity) to this chat. */
export function CousinsChip({
  on,
  disabled,
  onChange,
}: {
  on: readonly string[]
  disabled?: boolean
  onChange: (cousins: CousinId[]) => void
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [installed, setInstalled] = useState<CousinId[] | null>(null)
  const ref = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open || installed) return
    let live = true
    void installedCousins().then((list) => {
      if (live) setInstalled(list)
    })
    return () => {
      live = false
    }
  }, [open, installed])

  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('pointerdown', close, true)
    window.addEventListener('keydown', escape, true)
    return () => {
      window.removeEventListener('pointerdown', close, true)
      window.removeEventListener('keydown', escape, true)
    }
  }, [open])

  const connected = COUSIN_IDS.filter((id) => on.includes(id))
  const toggle = (id: CousinId) =>
    onChange(connected.includes(id) ? connected.filter((c) => c !== id) : [...connected, id])

  return (
    <div className={styles.cousins} ref={ref}>
      <button
        type="button"
        className={styles.masterChip}
        data-on={connected.length > 0}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        title={t('claudeChat.cousinsHint')}
        disabled={disabled}
      >
        <Users size={13} />
        {connected.length
          ? `${t('claudeChat.cousins')} · ${connected.map((id) => COUSIN_NAMES[id]).join(', ')}`
          : t('claudeChat.cousins')}
      </button>
      {open ? (
        <div className={styles.cousinsMenu} role="menu" aria-label={t('claudeChat.cousins')}>
          <p className={styles.cousinsNote}>{t('claudeChat.cousinsHint')}</p>
          {installed !== null && installed.length === 0 ? (
            <p className={styles.cousinsNote}>{t('claudeChat.cousinsNone')}</p>
          ) : null}
          {COUSIN_IDS.map((id) => {
            const available = installed?.includes(id) ?? false
            const checked = connected.includes(id)
            return (
              <button
                key={id}
                type="button"
                role="menuitemcheckbox"
                aria-checked={checked}
                className={styles.cousinsItem}
                disabled={!available}
                onClick={() => toggle(id)}
              >
                <span className={styles.cousinsCheck} data-on={checked}>
                  {checked ? <Check size={11} /> : null}
                </span>
                <span>{COUSIN_NAMES[id]}</span>
                {installed !== null && !available ? (
                  <span className={styles.cousinsMissing}>
                    {t('claudeChat.cousinsNotInstalled')}
                  </span>
                ) : null}
              </button>
            )
          })}
          <p className={styles.cousinsNote}>{t('claudeChat.cousinsRestart')}</p>
        </div>
      ) : null}
    </div>
  )
}
