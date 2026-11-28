import { Plus, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import {
  type ManualAgent,
  manualAgentMessage,
  type ManualAgentModel,
  type ManualCousin,
} from '../../lib/claudeChat/manualAgent'
import { findTab } from '../../lib/cousinLink'
import { useT } from '../../lib/i18n'
import { useClaudeChatStore } from '../../stores/claudeChatStore'
import { useProjectsStore } from '../../stores/projectsStore'
import styles from './AgentLauncher.module.css'
import { KIND_LABELS } from './AgentTree'

const MODELS: ManualAgentModel[] = ['haiku', 'sonnet', 'opus', 'fable']
const COUSINS: ManualCousin[] = ['codex', 'antigravity', 'kimi']

/** Connects a cousin to the chat when it is not yet, so the lead has its tool. */
function ensureCousin(tabId: string, cousin: ManualCousin) {
  const ref = findTab(tabId)
  const cousins = ref?.tab.cousins ?? []
  if (!ref || cousins.includes(cousin)) return
  const next = [...cousins, cousin]
  useProjectsStore.getState().setSubTabCousins(ref.projectId, ref.terminalId, ref.tabId, next)
  useClaudeChatStore.getState().setCousins(tabId, next)
}

/**
 * "+ Agent": the person starts an agent by hand in a Claude chat, a Claude subagent on a chosen
 * model or a cousin agent, with an instruction; the lead starts it and it shows on the map.
 */
export function AgentLauncher({
  tabId,
  compact = false,
  up = false,
}: {
  tabId: string
  compact?: boolean
  /** Opens above the button, for the composer at the bottom of the chat. */
  up?: boolean
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [who, setWho] = useState<'claude' | 'cousin'>('claude')
  const [model, setModel] = useState<ManualAgentModel>('haiku')
  const [cousin, setCousin] = useState<ManualCousin>('codex')
  const [mode, setMode] = useState<'read' | 'write'>('read')
  const [instruction, setInstruction] = useState('')
  const box = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent) => {
      if (box.current && !box.current.contains(event.target as Node)) setOpen(false)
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

  const start = () => {
    const text = instruction.trim()
    if (!text) return
    const agent: ManualAgent =
      who === 'claude' ? { kind: 'claude', model } : { kind: 'cousin', cousin, mode }
    if (agent.kind === 'cousin') ensureCousin(tabId, agent.cousin)
    const store = useClaudeChatStore.getState()
    store.send(tabId, manualAgentMessage(agent, text))
    const status = store.chats[tabId]?.status
    if (status === 'exited' || status === 'idle') void store.restart(tabId)
    setInstruction('')
    setOpen(false)
  }

  return (
    <div className={styles.wrap} ref={box}>
      <button
        type="button"
        className={styles.trigger}
        data-compact={compact}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        title={t('agentLauncher.hint')}
      >
        <Plus size={13} />
        {t('agentLauncher.button')}
      </button>
      {open ? (
        <div
          className={styles.popover}
          data-up={up}
          role="dialog"
          aria-label={t('agentLauncher.title')}
        >
          <header className={styles.head}>
            <span className={styles.title}>{t('agentLauncher.title')}</span>
            <button
              type="button"
              className={styles.close}
              onClick={() => setOpen(false)}
              aria-label={t('agentLauncher.close')}
            >
              <X size={13} />
            </button>
          </header>
          <div className={styles.segmented} role="tablist">
            {(['claude', 'cousin'] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={who === value}
                data-on={who === value}
                onClick={() => setWho(value)}
              >
                {value === 'claude' ? 'Claude' : t('agentLauncher.cousin')}
              </button>
            ))}
          </div>
          <div className={styles.chips}>
            {who === 'claude'
              ? MODELS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={styles.chip}
                    data-kind={value}
                    data-on={model === value}
                    onClick={() => setModel(value)}
                  >
                    <span className={styles.chipDot} />
                    <span className={styles.chipName}>{KIND_LABELS[value]}</span>
                    <span className={styles.chipHint}>{t(`agentLauncher.model.${value}`)}</span>
                  </button>
                ))
              : COUSINS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={styles.chip}
                    data-kind={value}
                    data-on={cousin === value}
                    onClick={() => setCousin(value)}
                  >
                    <span className={styles.chipDot} />
                    <span className={styles.chipName}>{KIND_LABELS[value]}</span>
                  </button>
                ))}
          </div>
          {who === 'cousin' ? (
            <label className={styles.modeRow}>
              <input
                type="checkbox"
                checked={mode === 'write'}
                onChange={(event) => setMode(event.target.checked ? 'write' : 'read')}
              />
              {t('agentLauncher.canEdit')}
            </label>
          ) : null}
          <textarea
            className={styles.instruction}
            value={instruction}
            rows={4}
            autoFocus
            placeholder={t('agentLauncher.placeholder')}
            onChange={(event) => setInstruction(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                start()
              }
            }}
          />
          <footer className={styles.foot}>
            <span className={styles.note}>{t('agentLauncher.note')}</span>
            <button
              type="button"
              className={styles.start}
              disabled={!instruction.trim()}
              onClick={start}
            >
              {t('agentLauncher.start')}
            </button>
          </footer>
        </div>
      ) : null}
    </div>
  )
}
