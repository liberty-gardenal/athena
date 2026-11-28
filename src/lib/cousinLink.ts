/**
 * Linking a Codex or Antigravity chat to a Claude chat as its cousin: the Claude chat gets that
 * cousin (its athena-cousins tool) and Master mode, and the cousin tab remembers which chat leads
 * it.
 */

import { masterEnabled, useClaudeChatStore } from '../stores/claudeChatStore'
import { useProjectsStore } from '../stores/projectsStore'
import type { ChatItem } from './claudeChat/protocol'
import { COUSIN_NAMES } from './cousins'
import type { Project, SubTab, Terminal } from './types'

export type TabRef = { projectId: string; terminalId: string; tabId: string }

/** Chat agents that can be linked under a Claude chat and run its delegated tasks live. */
export const LINKABLE_COUSINS = ['codex', 'antigravity'] as const
export type LinkableCousin = (typeof LINKABLE_COUSINS)[number]

export function isLinkableCousin(agent: string): agent is LinkableCousin {
  return (LINKABLE_COUSINS as readonly string[]).includes(agent)
}
export type ClaudeChatRef = TabRef & { name: string; tab: SubTab }

/** Claude tabs of a project that run as a chat (cousins reach chats only). */
export function claudeChatsIn(project: Project | undefined, chatDefault: boolean): ClaudeChatRef[] {
  if (!project) return []
  return project.terminals.flatMap((terminal) =>
    terminal.disabled
      ? []
      : terminal.tabs
          .filter(
            (tab) =>
              tab.type === 'claude' && (tab.view ?? (chatDefault ? 'chat' : 'terminal')) === 'chat',
          )
          .map((tab) => ({
            projectId: project.id,
            terminalId: terminal.id,
            tabId: tab.id,
            name: tab.name,
            tab,
          })),
  )
}

/**
 * Terminals that sit in a Claude chat's wing in the sidebar: a pane whose tab is linked to a
 * Claude chat in another pane of the project folds under that pane.
 */
export function cousinWings(project: Project): {
  wings: Map<string, Terminal[]>
  nested: Set<string>
} {
  const claudePane = new Map<string, string>()
  for (const terminal of project.terminals) {
    for (const tab of terminal.tabs) if (tab.type === 'claude') claudePane.set(tab.id, terminal.id)
  }
  const wings = new Map<string, Terminal[]>()
  const nested = new Set<string>()
  for (const terminal of project.terminals) {
    if (terminal.gsdSyncViewer) continue
    const host = terminal.tabs
      .map((tab) => (tab.cousinOf ? claudePane.get(tab.cousinOf) : undefined))
      .find((id) => id && id !== terminal.id)
    if (!host) continue
    wings.set(host, [...(wings.get(host) ?? []), terminal])
    nested.add(terminal.id)
  }
  return { wings, nested }
}

export function findTab(tabId: string): (TabRef & { tab: SubTab }) | null {
  for (const project of useProjectsStore.getState().projects) {
    for (const terminal of project.terminals) {
      const tab = terminal.tabs.find((item) => item.id === tabId)
      if (tab) return { projectId: project.id, terminalId: terminal.id, tabId, tab }
    }
  }
  return null
}

function setClaudeCousins(claude: TabRef, cousins: string[]) {
  useProjectsStore
    .getState()
    .setSubTabCousins(claude.projectId, claude.terminalId, claude.tabId, cousins)
  useClaudeChatStore.getState().setCousins(claude.tabId, cousins)
}

/** Whether another tab of the same agent still leads from this Claude chat. */
function otherLinked(claudeTabId: string, agent: string, except: string): boolean {
  return useProjectsStore
    .getState()
    .projects.some((project) =>
      project.terminals.some((terminal) =>
        terminal.tabs.some(
          (tab) => tab.id !== except && tab.type === agent && tab.cousinOf === claudeTabId,
        ),
      ),
    )
}

/** The cousin id a linked tab answers as (its agent); Codex for older callers. */
function cousinAgent(ref: TabRef): string {
  return findTab(ref.tabId)?.tab.type ?? 'codex'
}

export function unlinkCousin(cousin: TabRef): void {
  const current = findTab(cousin.tabId)?.tab.cousinOf
  const agent = cousinAgent(cousin)
  useProjectsStore
    .getState()
    .setSubTabCousinOf(cousin.projectId, cousin.terminalId, cousin.tabId, undefined)
  if (!current || otherLinked(current, agent, cousin.tabId)) return
  const claude = findTab(current)
  if (!claude) return
  setClaudeCousins(
    claude,
    (claude.tab.cousins ?? []).filter((id) => id !== agent),
  )
}

export function linkCousin(cousin: TabRef, claude: TabRef): void {
  const current = findTab(cousin.tabId)?.tab.cousinOf
  if (current && current !== claude.tabId) unlinkCousin(cousin)
  const agent = cousinAgent(cousin)
  useProjectsStore
    .getState()
    .setSubTabCousinOf(cousin.projectId, cousin.terminalId, cousin.tabId, claude.tabId)
  const cousins = findTab(claude.tabId)?.tab.cousins ?? []
  if (!cousins.includes(agent)) setClaudeCousins(claude, [...cousins, agent])
  // Claude leads: Master mode is what makes it delegate by weight, cousins included.
  if (!masterEnabled()) useClaudeChatStore.getState().setMaster(true)
}

const ASKED_LIMIT = 400
const ANSWER_LIMIT = 1200
const SUMMARY_LIMIT = 6000

const clip = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit).trimEnd()}…` : text

/**
 * What the person did directly in a cousin chat (Codex, Antigravity) since `afterId`, as a message
 * for the Claude chat leading it. Tasks Claude delegated are left out: Claude already has their
 * results. Null when there is nothing new.
 */
export function codexSummaryForClaude(
  items: readonly ChatItem[],
  afterId: string | null,
  agent: LinkableCousin = 'codex',
): { text: string; lastId: string } | null {
  const name = COUSIN_NAMES[agent]
  const start = afterId ? items.findIndex((item) => item.id === afterId) + 1 : 0
  const fresh = items.slice(start)
  if (!fresh.length) return null
  type Turn = { asked: string; answer: string; files: Set<string>; commands: number }
  const turns: Turn[] = []
  let delegated = false
  for (const item of fresh) {
    if (item.kind === 'notice' && item.code === 'cousinTask') {
      delegated = true
      continue
    }
    if (delegated) {
      if (item.kind === 'result') delegated = false
      continue
    }
    if (item.kind === 'user') {
      turns.push({ asked: item.text, answer: '', files: new Set(), commands: 0 })
      continue
    }
    const turn = turns.at(-1)
    if (!turn || item.kind !== 'assistant') continue
    for (const block of item.blocks) {
      if (block.type === 'text' && block.text.trim()) turn.answer = block.text.trim()
      if (block.type === 'tool_use' && block.name === 'Bash') turn.commands += 1
      if (block.type === 'tool_use' && block.name === 'Edit') {
        const path = typeof block.input.file_path === 'string' ? block.input.file_path : ''
        if (path) turn.files.add(path.replace(/ \(\+\d+\)$/, ''))
      }
    }
  }
  if (!turns.length) return null
  const lines = turns.map((turn, index) => {
    const parts = [`${index + 1}. Asked: ${clip(turn.asked.trim(), ASKED_LIMIT)}`]
    if (turn.answer) parts.push(`   ${name} answered: ${clip(turn.answer, ANSWER_LIMIT)}`)
    if (turn.files.size) parts.push(`   Files edited: ${[...turn.files].join(', ')}`)
    if (turn.commands) parts.push(`   Commands run: ${turn.commands}`)
    return parts.join('\n')
  })
  const text = clip(
    `[${name} chat update] Work done directly in the ${name} chat linked to you, since the last update. Take it into account; check the files before building on them.\n\n${lines.join('\n\n')}`,
    SUMMARY_LIMIT,
  )
  return { text, lastId: fresh[fresh.length - 1].id }
}
