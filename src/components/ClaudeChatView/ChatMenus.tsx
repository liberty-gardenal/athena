import { Check } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'

import type { ChatCommand, ChatMcpServer } from '../../lib/claudeChat/protocol'
import { type MessageKey, useT } from '../../lib/i18n'
import {
  type ComposerMode,
  effortLabelKey,
  MODE_DESCRIPTIONS,
  MODE_ICONS,
  MODE_LABELS,
} from './chatModes'
import styles from './ClaudeChatView.module.css'

/** Closes on Escape or a click outside `ref`. */
function useDismiss(open: boolean, onClose: () => void, ref: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open, onClose, ref])
}

/** Dots that pick one value of an ordered list, like the effort slider in the IDE extensions. */
export function EffortSlider({
  levels,
  value,
  onChange,
}: {
  levels: string[]
  value: string
  onChange: (level: string) => void
}) {
  const t = useT()
  const index = Math.max(0, levels.indexOf(value))
  return (
    <div className={styles.effortTrack} role="radiogroup" aria-label={t('claudeChat.effort')}>
      <span
        className={styles.effortFill}
        style={{ width: `calc(${(index / Math.max(1, levels.length - 1)) * 100}% + 10px)` }}
        aria-hidden
      />
      {levels.map((level, i) => {
        const key = effortLabelKey(level)
        return (
          <button
            key={level}
            type="button"
            role="radio"
            aria-checked={i === index}
            className={styles.effortStop}
            data-active={i <= index}
            data-current={i === index}
            title={key ? t(key) : level}
            aria-label={key ? t(key) : level}
            onClick={() => onChange(level)}
          />
        )
      })}
    </div>
  )
}

export function ModeMenu({
  open,
  onClose,
  modes,
  mode,
  onModeChange,
  effortLevels,
  effort,
  onEffortChange,
}: {
  open: boolean
  onClose: () => void
  modes: ComposerMode[]
  mode: string
  onModeChange: (mode: ComposerMode) => void
  effortLevels: string[]
  effort: string
  onEffortChange: (level: string) => void
}) {
  const t = useT()
  const ref = useRef<HTMLDivElement | null>(null)
  useDismiss(open, onClose, ref)
  if (!open) return null
  const effortKey = effortLabelKey(effort)
  return (
    <div ref={ref} className={`${styles.menu} ${styles.modeMenu}`} role="menu">
      <div className={styles.menuHeader}>
        <span>{t('claudeChat.modesTitle')}</span>
        <span className={styles.menuHint}>
          <kbd>⇧</kbd>+<kbd>tab</kbd> {t('claudeChat.modesHint')}
        </span>
      </div>
      {modes.map((value) => {
        const Icon = MODE_ICONS[value]
        const active = value === mode
        return (
          <button
            key={value}
            type="button"
            role="menuitemradio"
            aria-checked={active}
            className={styles.menuItem}
            data-active={active}
            data-mode={value}
            onClick={() => {
              onModeChange(value)
              onClose()
            }}
          >
            <Icon size={16} className={styles.menuItemIcon} />
            <span className={styles.menuItemText}>
              <span className={styles.menuItemTitle}>{t(MODE_LABELS[value])}</span>
              <span className={styles.menuItemDescription}>{t(MODE_DESCRIPTIONS[value])}</span>
            </span>
            {active ? <Check size={14} className={styles.menuCheck} /> : null}
          </button>
        )
      })}
      {effortLevels.length ? (
        <>
          <div className={styles.menuDivider} />
          <div className={styles.effortRow}>
            <span>
              {t('claudeChat.effort')}
              {effortKey ? <span className={styles.menuHint}> ({t(effortKey)})</span> : null}
            </span>
            <EffortSlider levels={effortLevels} value={effort} onChange={onEffortChange} />
          </div>
        </>
      ) : null}
    </div>
  )
}

export type PaletteAction = {
  id: string
  label: string
  hint?: ReactNode
  disabled?: boolean
  run: () => void
}

export type PaletteSection = { title: string; actions: PaletteAction[]; extra?: ReactNode }

const MCP_STATUS_KEYS: Record<string, MessageKey> = {
  connected: 'claudeChat.mcpStatus.connected',
  'needs-auth': 'claudeChat.mcpStatus.needsAuth',
  failed: 'claudeChat.mcpStatus.failed',
  pending: 'claudeChat.mcpStatus.pending',
  disabled: 'claudeChat.mcpStatus.disabled',
}

export function McpList({ servers }: { servers: ChatMcpServer[] }) {
  const t = useT()
  if (!servers.length) return <p className={styles.menuEmpty}>{t('claudeChat.mcpNone')}</p>
  return (
    <ul className={styles.mcpList}>
      {servers.map((server) => {
        const key = MCP_STATUS_KEYS[server.status]
        return (
          <li key={server.name} className={styles.mcpRow} data-status={server.status}>
            <span className={styles.mcpDot} aria-hidden />
            <span className={styles.mcpName}>{server.name.replace(/^claude\.ai /, '')}</span>
            <span className={styles.mcpState}>{key ? t(key) : server.status}</span>
          </li>
        )
      })}
    </ul>
  )
}

export function CommandPalette({
  open,
  onClose,
  sections,
  commands,
  onCommand,
}: {
  open: boolean
  onClose: () => void
  sections: PaletteSection[]
  commands: ChatCommand[]
  onCommand: (command: ChatCommand) => void
}) {
  const t = useT()
  const ref = useRef<HTMLDivElement | null>(null)
  const [query, setQuery] = useState('')
  useDismiss(open, onClose, ref)
  useEffect(() => {
    if (open) setQuery('')
  }, [open])

  const needle = query.trim().toLowerCase()
  const visibleSections = useMemo(
    () =>
      sections
        .map((section) => ({
          ...section,
          actions: section.actions.filter((action) => action.label.toLowerCase().includes(needle)),
        }))
        .filter((section) => section.actions.length || (!needle && section.extra)),
    [sections, needle],
  )
  const visibleCommands = useMemo(
    () =>
      commands
        .filter(
          (command) =>
            command.name.toLowerCase().includes(needle) ||
            command.description.toLowerCase().includes(needle),
        )
        .slice(0, needle ? 40 : 12),
    [commands, needle],
  )

  if (!open) return null
  return (
    <div ref={ref} className={`${styles.menu} ${styles.palette}`} role="dialog">
      <input
        className={styles.paletteFilter}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={t('claudeChat.paletteFilter')}
        autoFocus
      />
      <div className={styles.paletteBody}>
        {visibleSections.map((section) => (
          <section key={section.title} className={styles.paletteSection}>
            <h4 className={styles.paletteTitle}>{section.title}</h4>
            {section.actions.map((action) => (
              <button
                key={action.id}
                type="button"
                className={styles.paletteItem}
                disabled={action.disabled}
                onClick={() => {
                  action.run()
                  onClose()
                }}
              >
                <span>{action.label}</span>
                {action.hint ? <span className={styles.paletteHint}>{action.hint}</span> : null}
              </button>
            ))}
            {!needle && section.extra ? section.extra : null}
          </section>
        ))}
        {visibleCommands.length ? (
          <section className={styles.paletteSection}>
            <h4 className={styles.paletteTitle}>{t('claudeChat.paletteCommands')}</h4>
            {visibleCommands.map((command) => (
              <button
                key={command.name}
                type="button"
                className={styles.paletteItem}
                onClick={() => {
                  onCommand(command)
                  onClose()
                }}
              >
                <span className={styles.commandName}>/{command.name}</span>
                <span className={styles.paletteHint}>{command.description}</span>
              </button>
            ))}
          </section>
        ) : null}
      </div>
    </div>
  )
}

/** A ring that fills with the context in use; it turns amber, then red, as compaction nears. */
export function ContextRing({
  usage,
  autoCompactAt,
  disabled,
  onCompact,
}: {
  usage: number
  autoCompactAt: number
  disabled: boolean
  onCompact: () => void
}) {
  const t = useT()
  const [hover, setHover] = useState(false)
  const radius = 7
  const circumference = 2 * Math.PI * radius
  const level = usage >= autoCompactAt ? 'high' : usage >= autoCompactAt * 0.75 ? 'mid' : 'low'
  const left = Math.max(0, Math.round((autoCompactAt - usage) * 100))
  return (
    <span className={styles.ringWrap}>
      <button
        type="button"
        className={styles.ring}
        data-level={level}
        disabled={disabled}
        onClick={onCompact}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onFocus={() => setHover(true)}
        onBlur={() => setHover(false)}
        aria-label={t('claudeChat.compactNow')}
      >
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden>
          <circle cx="9" cy="9" r={radius} className={styles.ringTrack} />
          <circle
            cx="9"
            cy="9"
            r={radius}
            className={styles.ringValue}
            strokeDasharray={circumference}
            strokeDashoffset={circumference * (1 - usage)}
          />
        </svg>
      </button>
      {hover ? (
        <span className={styles.ringTip} role="tooltip">
          <span>{t('claudeChat.contextLeft', { percent: left })}</span>
          <span className={styles.ringTipHint}>{t('claudeChat.contextClick')}</span>
        </span>
      ) : null}
    </span>
  )
}
