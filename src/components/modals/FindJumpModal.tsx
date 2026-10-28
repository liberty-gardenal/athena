import {
  Bot,
  Boxes,
  ChevronRight,
  Cloud,
  Code2,
  Feather,
  Gift,
  type LucideIcon,
  Moon,
  MousePointer2,
  Sparkles,
  Terminal,
  Waves,
  Zap,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'

import {
  type AppCommand,
  appCommands,
  commandSectionLabel,
  matchScore,
  suggestedCommands,
} from '../../lib/appCommands'
import { useT } from '../../lib/i18n'
import {
  type JumpAttention,
  jumpSessions,
  rankSessions,
  recentSessions,
} from '../../lib/jumpRanking'
import { formatShortcut } from '../../lib/platform'
import { commandContributions, commandLabel, useContributions } from '../../lib/plugins'
import type { AgentType, BuiltinAgentType } from '../../lib/types'
import { useClaudeChatStore } from '../../stores/claudeChatStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import controls from './controls.module.css'
import styles from './FindJumpModal.module.css'
import { Modal } from './Modal'

const ICONS: Record<BuiltinAgentType, LucideIcon> = {
  shell: Terminal,
  wsl: Terminal,
  claude: Sparkles,
  codex: Code2,
  copilot: Bot,
  cursor: MousePointer2,
  antigravity: Sparkles,
  opencode: Boxes,
  freebuff: Gift,
  mimo: Bot,
  kiro: Cloud,
  kimi: Moon,
  grok: Zap,
  codewhale: Waves,
  hermes: Feather,
}

type TerminalHit = {
  kind: 'terminal'
  key: string
  projectId: string
  projectName: string
  terminalId: string
  terminalName: string
  type: AgentType
  cwd: string
  attention: JumpAttention
  /** Position among the recent rows, reachable with ⌘1–⌘6. */
  recentIndex?: number
}

type CommandHit = {
  kind: 'command'
  key: string
  label: string
  icon: LucideIcon | undefined
  run: () => void | Promise<void>
}

type ActionHit = {
  kind: 'action'
  key: string
  command: AppCommand
  /** Position among the suggested rows on an empty query. */
  suggestedIndex?: number
}

type Hit = TerminalHit | CommandHit | ActionHit

/** Rows a search shows at most, so a typo does not list the whole app. */
const SEARCH_LIMIT = 40

export function FindJumpModal() {
  const t = useT()
  const open = useUiStore((s) => s.openModal === 'findJump')
  const closeModal = useUiStore((s) => s.closeModal)
  const projects = useProjectsStore((s) => s.projects)
  const chats = useClaudeChatStore((s) => s.chats)
  const currentTerminalId = useUiStore((s) => s.activeTerminal?.terminalId)
  const revealTerminal = useProjectsStore((s) => s.revealTerminal)

  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      setQuery('')
      setCursor(0)

      setTimeout(() => inputRef.current?.focus(), 50)
    }
  }, [open])

  const commands = useContributions(commandContributions)
  // Built on open: the rows depend on what is running, signed in and selected right now.
  const actions = useMemo(() => (open ? appCommands(t) : []), [open, t])

  const hits = useMemo<Hit[]>(() => {
    const q = query.trim().toLowerCase()
    const toAction = (command: AppCommand, suggestedIndex?: number): ActionHit => ({
      kind: 'action',
      key: `action:${command.id}`,
      command,
      suggestedIndex,
    })

    const commandHits: CommandHit[] = commands
      .map((command) => ({
        kind: 'command' as const,
        key: `command:${command.id}`,
        label: commandLabel(t, command),
        icon: command.icon as LucideIcon | undefined,
        run: command.run,
        haystack: `${commandLabel(t, command)} ${command.keywords ?? ''}`.toLowerCase(),
      }))
      .filter((hit) => !q || hit.haystack.includes(q))
      .map(({ haystack: _haystack, ...hit }) => hit)

    const sessions = jumpSessions(projects, chats)
    const toHit = (session: (typeof sessions)[number], recentIndex?: number): TerminalHit => ({
      kind: 'terminal',
      key: `terminal:${session.projectId}:${session.terminalId}`,
      projectId: session.projectId,
      projectName: session.projectName,
      terminalId: session.terminalId,
      terminalName: session.name,
      type: session.type,
      cwd: session.cwd,
      attention: session.attention,
      recentIndex,
    })

    if (!q) {
      // Where you are needed first, then what you most likely want to do, then everything else.
      const recent = recentSessions(sessions, currentTerminalId)
      const recentIds = new Set(recent.map((session) => session.terminalId))
      const rest = rankSessions(sessions.filter((session) => !recentIds.has(session.terminalId)))
      return [
        ...recent.map((session, index) => toHit(session, index)),
        ...suggestedCommands(actions)
          .slice(0, 6)
          .map((command, index) => toAction(command, index)),
        ...commandHits,
        ...rest.map((session) => toHit(session)),
      ].slice(0, 50)
    }

    const scored: { hit: Hit; score: number }[] = []
    for (const command of actions) {
      const score = Math.max(
        matchScore(q, command.label),
        matchScore(q, `${command.detail ?? ''} ${command.keywords ?? ''}`) * 0.9,
      )
      if (score > 0) scored.push({ hit: toAction(command), score })
    }
    for (const session of rankSessions(sessions)) {
      const score = Math.max(
        matchScore(q, session.name),
        matchScore(q, `${session.projectName} ${session.cwd}`) * 0.9,
      )
      if (score > 0) scored.push({ hit: toHit(session), score })
    }
    for (const hit of commandHits) scored.push({ hit, score: 1.2 })
    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, SEARCH_LIMIT)
      .map((entry) => entry.hit)
  }, [actions, chats, commands, currentTerminalId, projects, query, t])

  const jump = (hit: Hit) => {
    if (hit.kind === 'command') {
      closeModal()
      void hit.run()
      return
    }
    if (hit.kind === 'action') {
      closeModal()
      void hit.command.run()
      return
    }
    revealTerminal(hit.projectId, hit.terminalId)
    useUiStore.getState().setActiveTerminal(hit.projectId, hit.terminalId)
    useUiStore.getState().setActiveView('workspace')
    useUiStore.getState().requestPaneFocus(hit.terminalId)
    closeModal()
  }

  const onKey = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && /^[1-6]$/.test(e.key)) {
      const hit = hits.find((h) => h.kind === 'terminal' && h.recentIndex === Number(e.key) - 1)
      if (hit) {
        e.preventDefault()
        jump(hit)
      }
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setCursor((c) => Math.min(c + 1, hits.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setCursor((c) => Math.max(c - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const hit = hits[cursor]
      if (hit) jump(hit)
    }
  }

  return (
    <Modal open={open} onClose={closeModal} title={t('commands.title')} width={560}>
      <input
        ref={inputRef}
        className={controls.input}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value)
          setCursor(0)
        }}
        onKeyDown={onKey}
        placeholder={t('commands.placeholder')}
        autoFocus
      />

      <div style={{ marginTop: 12, maxHeight: 320, overflowY: 'auto' }}>
        {hits.length === 0 ? (
          <div style={{ padding: 24, textAlign: 'center', color: 'var(--fg-faint)' }}>
            {t('term.nothingFound')}
          </div>
        ) : (
          hits.map((hit, i) => {
            const searching = Boolean(query.trim())
            const sectionLabel =
              !searching && hit.kind === 'terminal' && hit.recentIndex === 0
                ? t('term.findRecent')
                : !searching && hit.kind === 'action' && hit.suggestedIndex === 0
                  ? t('commands.suggested')
                  : null
            const Icon =
              hit.kind === 'command'
                ? (hit.icon ?? ChevronRight)
                : hit.kind === 'action'
                  ? hit.command.icon
                  : (ICONS[hit.type as BuiltinAgentType] ?? Bot)
            const active = i === cursor
            return (
              <div key={hit.key}>
                {sectionLabel ? <div className={styles.section}>{sectionLabel}</div> : null}
                <button
                  type="button"
                  onClick={() => jump(hit)}
                  onMouseEnter={() => setCursor(i)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    width: '100%',
                    padding: '8px 10px',
                    borderRadius: 'var(--radius-sm)',
                    background: active ? 'var(--accent-faint)' : 'transparent',
                    color: 'var(--fg)',
                    textAlign: 'left',
                    cursor: 'pointer',
                    fontSize: 13,
                  }}
                >
                  <Icon size={14} />
                  {hit.kind === 'terminal' && hit.attention !== 'idle' ? (
                    <span
                      className={styles.attention}
                      data-attention={hit.attention}
                      title={
                        hit.attention === 'needsYou'
                          ? t('term.findNeedsYou')
                          : t('term.findFinished')
                      }
                    />
                  ) : null}
                  <span style={{ fontWeight: 500 }}>
                    {hit.kind === 'command'
                      ? hit.label
                      : hit.kind === 'action'
                        ? hit.command.label
                        : hit.terminalName}
                  </span>
                  <span className={styles.detail}>
                    ·{' '}
                    {hit.kind === 'terminal'
                      ? hit.projectName
                      : hit.kind === 'action'
                        ? (hit.command.detail ?? commandSectionLabel(t, hit.command.section))
                        : t('term.findCommandGroup')}
                  </span>
                  {hit.kind === 'action' && hit.command.shortcut ? (
                    <kbd className={styles.shortcut} style={{ marginLeft: 'auto' }}>
                      {formatShortcut(hit.command.shortcut)}
                    </kbd>
                  ) : null}
                  {hit.kind === 'terminal' && hit.cwd ? (
                    <span
                      style={{
                        marginLeft: 'auto',
                        fontSize: 10,
                        fontFamily: 'var(--font-mono)',
                        color: 'var(--fg-faint)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        maxWidth: 220,
                      }}
                      title={hit.cwd}
                    >
                      {hit.cwd}
                    </span>
                  ) : null}
                  {hit.kind === 'terminal' && hit.recentIndex !== undefined ? (
                    <kbd className={styles.shortcut}>
                      {navigator.platform.includes('Mac') ? '⌘' : 'Ctrl+'}
                      {hit.recentIndex + 1}
                    </kbd>
                  ) : null}
                </button>
              </div>
            )
          })
        )}
      </div>
    </Modal>
  )
}
