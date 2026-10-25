/**
 * What Athena tells the phone through the cloud relay, and how a phone's answer becomes a chat
 * action. Pure on purpose: the hook in `useCloudRelay` feeds it store state and sends the result.
 */

import { summarizeTool } from '../components/ClaudeChatView/toolSummary'
import type { ChatPermissionRequest, PermissionDecision } from './claudeChat/protocol'
import type { Project } from './types'

type ChatLike = {
  agent: string
  status: string
  busy: boolean
  generation: number | null
  items: ReadonlyArray<Record<string, unknown> & { kind: string }>
  toolResults: Record<string, { content: string; isError: boolean }>
  pending: ChatPermissionRequest[]
}

export type RelayChatSummary = {
  id: string
  /** The project whose picture the phone shows; null for the Hermes assistant. */
  projectId: string | null
  assistant: boolean
  title: string
  agent: string
  project: string
  busy: boolean
  pending: number
  preview: string
}

export type RelayItem =
  | { kind: 'user'; text: string }
  | { kind: 'notice'; text: string; tone: string }
  | {
      kind: 'assistant'
      blocks: (
        | { type: 'text'; text: string }
        | { type: 'thinking' }
        | { type: 'tool'; name: string; summary: string; state: string }
      )[]
    }

export type RelayPending = { requestId: string; toolName: string; title: string; detail: string }

/** Items a snapshot carries; older ones stay on the desktop. */
const SNAPSHOT_ITEMS = 60
const TEXT_LIMIT = 6000

const AGENT_NAMES: Record<string, string> = {
  claude: 'Claude',
  hermes: 'Hermes',
  grok: 'Grok',
  antigravity: 'Antigravity',
  kimi: 'Kimi',
}

function clip(text: string, limit = TEXT_LIMIT): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** Where a chat tab lives, for its title and project line. */
export function locateTab(
  projects: Project[],
  tabId: string,
): { title: string; project: string; projectId: string; cwd: string } | null {
  for (const project of projects) {
    for (const terminal of project.terminals) {
      const tab = terminal.tabs.find((t) => t.id === tabId)
      if (tab) {
        const title = terminal.customName ? terminal.name : tab.name || terminal.name
        return { title, project: project.name, projectId: project.id, cwd: tab.cwd }
      }
    }
  }
  return null
}

function lastAssistantText(chat: ChatLike): string {
  for (let i = chat.items.length - 1; i >= 0; i--) {
    const item = chat.items[i]
    if (item.kind !== 'assistant') continue
    const blocks = (item.blocks as { type: string; text?: string }[] | undefined) ?? []
    const text = blocks
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join(' ')
      .trim()
    if (text) return clip(text.replace(/\s+/g, ' '), 90)
  }
  return ''
}

/** Chats worth showing remotely: the ones Athena has running or on screen. */
export function chatSummaries(
  chats: Record<string, ChatLike>,
  projects: Project[],
  assistantId: string,
): RelayChatSummary[] {
  const out: RelayChatSummary[] = []
  for (const [id, chat] of Object.entries(chats)) {
    if (chat.generation === null && !chat.items.length) continue
    const place = locateTab(projects, id)
    const isAssistant = id === assistantId
    if (!place && !isAssistant) continue
    out.push({
      id,
      projectId: place?.projectId ?? null,
      assistant: isAssistant,
      title: isAssistant ? 'Hermes' : (place?.title ?? AGENT_NAMES[chat.agent] ?? chat.agent),
      agent: chat.agent,
      project: isAssistant ? 'Assistente' : (place?.project ?? ''),
      busy: chat.busy,
      pending: chat.pending.length,
      preview: lastAssistantText(chat),
    })
  }
  // Waiting on you first, then working, then the rest.
  return out.sort((a, b) => b.pending - a.pending || Number(b.busy) - Number(a.busy))
}

/** One chat as the phone draws it: recent turns, tool lines and open permission prompts. */
export function chatSnapshot(
  chat: ChatLike,
  cwd: string,
): { items: RelayItem[]; pending: RelayPending[] } {
  const items: RelayItem[] = []
  for (const item of chat.items.slice(-SNAPSHOT_ITEMS)) {
    if (item.kind === 'user') {
      items.push({ kind: 'user', text: clip(String(item.text ?? '')) })
    } else if (item.kind === 'notice') {
      const text = String(item.text ?? '') || String(item.code ?? '')
      if (text)
        items.push({ kind: 'notice', text: clip(text, 400), tone: String(item.tone ?? 'info') })
    } else if (item.kind === 'result' && item.isError) {
      items.push({ kind: 'notice', text: clip(String(item.text ?? 'Erro'), 400), tone: 'error' })
    } else if (item.kind === 'assistant' && !item.parentToolUseId) {
      const blocks: Extract<RelayItem, { kind: 'assistant' }>['blocks'] = []
      for (const block of (item.blocks as Record<string, unknown>[] | undefined) ?? []) {
        if (!block) continue
        if (block.type === 'text' && String(block.text ?? '').trim()) {
          blocks.push({ type: 'text', text: clip(String(block.text)) })
        } else if (block.type === 'thinking') {
          blocks.push({ type: 'thinking' })
        } else if (block.type === 'tool_use') {
          const summary = summarizeTool(
            String(block.name ?? ''),
            (block.input as Record<string, unknown>) ?? {},
            cwd,
          )
          const result = chat.toolResults[String(block.id ?? '')]
          blocks.push({
            type: 'tool',
            name: summary.label,
            summary: clip(summary.target ?? '', 160),
            state: result ? (result.isError ? 'error' : 'done') : chat.busy ? 'running' : 'stopped',
          })
        }
      }
      if (blocks.length) items.push({ kind: 'assistant', blocks })
    }
  }
  const pending = chat.pending.map((request) => {
    const command = typeof request.input.command === 'string' ? request.input.command : ''
    return {
      requestId: request.requestId,
      toolName: request.displayName ?? request.toolName,
      title: request.title ?? '',
      detail: clip(command || JSON.stringify(request.input, null, 2), 800),
    }
  })
  return { items, pending }
}

/** The phone's Permitir / Sempre / Negar as the decision the chat store takes. */
export function phoneDecision(request: ChatPermissionRequest, answer: string): PermissionDecision {
  if (answer === 'deny') return { behavior: 'deny', message: 'Negado pelo celular.' }
  if (answer === 'always') {
    // ACP agents pick their own "allow always" option when any permission update comes along.
    if (request.requestId.startsWith('acp:')) {
      return { behavior: 'allow', updatedPermissions: [{ type: 'acpAllowAlways' }] }
    }
    const rules = request.suggestions.filter((s) => s.type !== 'setMode')
    return rules.length ? { behavior: 'allow', updatedPermissions: rules } : { behavior: 'allow' }
  }
  return { behavior: 'allow' }
}
