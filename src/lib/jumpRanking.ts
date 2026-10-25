import type { Project } from './types'

/** What a session needs from the person: an answer, a look at a finished run, or nothing. */
export type JumpAttention = 'needsYou' | 'done' | 'idle'

export type JumpSession = {
  projectId: string
  projectName: string
  terminalId: string
  name: string
  type: string
  cwd: string
  attention: JumpAttention
  lastUsedAt: number
}

/** Rows the jump palette opens with, like Orca's "Recent Chats & Terminals". */
export const RECENT_LIMIT = 6

const ORDER: Record<JumpAttention, number> = { needsYou: 0, done: 1, idle: 2 }

export function jumpSessions(
  projects: Project[],
  pendingByTab: Record<string, { pending: unknown[] } | undefined>,
): JumpSession[] {
  return projects
    .filter((project) => !project.archived)
    .flatMap((project) =>
      project.terminals.map((terminal) => {
        const active =
          terminal.tabs.find((tab) => tab.id === terminal.activeTabId) ?? terminal.tabs[0]
        const attention: JumpAttention = terminal.tabs.some(
          (tab) => (pendingByTab[tab.id]?.pending.length ?? 0) > 0,
        )
          ? 'needsYou'
          : terminal.tabs.some((tab) => tab.completionUnread)
            ? 'done'
            : 'idle'
        return {
          projectId: project.id,
          projectName: project.name,
          terminalId: terminal.id,
          name: terminal.customName ? terminal.name : (active?.name ?? terminal.name),
          type: active?.type ?? 'shell',
          cwd: active?.cwd ?? terminal.cwd,
          attention,
          lastUsedAt: Math.max(
            terminal.lastUsedAt ?? 0,
            ...terminal.tabs.map((tab) => tab.lastUsedAt ?? 0),
          ),
        }
      }),
    )
}

/** Needs-you first, then finished, then idle; most recently used first within each. */
export function rankSessions(sessions: JumpSession[]): JumpSession[] {
  return [...sessions].sort(
    (a, b) => ORDER[a.attention] - ORDER[b.attention] || b.lastUsedAt - a.lastUsedAt,
  )
}

/**
 * The recent rows for an empty query. The idle pane already in front is left out, so every row
 * is somewhere to go.
 */
export function recentSessions(
  sessions: JumpSession[],
  currentTerminalId: string | undefined,
): JumpSession[] {
  return rankSessions(sessions)
    .filter((s) => !(s.terminalId === currentTerminalId && s.attention === 'idle'))
    .slice(0, RECENT_LIMIT)
}
