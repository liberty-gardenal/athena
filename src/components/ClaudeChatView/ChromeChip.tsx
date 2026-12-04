import { Check, ExternalLink, Globe } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { useT } from '../../lib/i18n'
import { openInBrowser } from '../../lib/tauri'
import { useClaudeChatStore } from '../../stores/claudeChatStore'
import { useProjectsStore } from '../../stores/projectsStore'
import styles from './ClaudeChatView.module.css'

const CHROME_EXTENSION_URL = 'https://claude.ai/chrome'

/**
 * The composer chip that lets this chat act in the person's own Chrome (Claude in Chrome), and
 * names the browser to prefer when several are signed in.
 */
export function ChromeChip({
  on,
  disabled,
  onToggle,
}: {
  on: boolean
  disabled?: boolean
  onToggle: () => void
}) {
  const t = useT()
  const preferred = useProjectsStore((s) => s.preferences.claudeChromeBrowser ?? '')
  const [open, setOpen] = useState(false)
  const [name, setName] = useState(preferred)
  const ref = useRef<HTMLDivElement | null>(null)

  useEffect(() => setName(preferred), [preferred])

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

  const save = () => useClaudeChatStore.getState().setChromeBrowser(name)

  return (
    <div className={styles.cousins} ref={ref}>
      <button
        type="button"
        className={styles.masterChip}
        data-on={on}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        title={on ? t('claudeChat.chromeOnHint') : t('claudeChat.chromeOffHint')}
        disabled={disabled}
      >
        <Globe size={13} />
        {on && preferred ? `${t('claudeChat.chrome')} · ${preferred}` : t('claudeChat.chrome')}
      </button>
      {open ? (
        <div className={styles.cousinsMenu} role="menu" aria-label={t('claudeChat.chrome')}>
          <p className={styles.cousinsNote}>{t('claudeChat.chromeOffHint')}</p>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={on}
            className={styles.cousinsItem}
            onClick={onToggle}
          >
            <span className={styles.cousinsCheck} data-on={on}>
              {on ? <Check size={11} /> : null}
            </span>
            <span>{t('claudeChat.chromeUse')}</span>
          </button>
          <label className={styles.chromeField}>
            <span>{t('claudeChat.chromeBrowser')}</span>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              onBlur={save}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  save()
                  setOpen(false)
                }
              }}
              placeholder={t('claudeChat.chromeBrowserPlaceholder')}
              maxLength={80}
              spellCheck={false}
            />
          </label>
          <p className={styles.cousinsNote}>{t('claudeChat.chromeBrowserHint')}</p>
          <button
            type="button"
            role="menuitem"
            className={styles.cousinsItem}
            onClick={() => void openInBrowser(CHROME_EXTENSION_URL).catch(() => undefined)}
          >
            <ExternalLink size={12} />
            <span>{t('claudeChat.chromeExtension')}</span>
          </button>
        </div>
      ) : null}
    </div>
  )
}
