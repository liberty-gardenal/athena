/**
 * What Athena tells the phone through the cloud relay, and how a phone's answer becomes a chat
 * action. Pure on purpose: the hook in `useCloudRelay` feeds it store state and sends the result.
 */

import { modesFor } from '../components/ClaudeChatView/chatModes'
import { summarizeTool, toolDiff } from '../components/ClaudeChatView/toolSummary'
import {
  type ChatItem,
  type ChatModel,
  type ChatPermissionRequest,
  type ChatTask,
  latestTodos,
  type PermissionDecision,
} from './claudeChat/protocol'
import { tabDisplayName } from './terminalFactory'
import type { Project } from './types'

type ChatLike = {
  agent: string
  status: string
  busy: boolean
  generation: number | null
  items: ReadonlyArray<Record<string, unknown> & { kind: string }>
  toolResults: Record<string, { content: string; isError: boolean }>
  pending: ChatPermissionRequest[]
  activeModel?: string | null
  modelChoice?: string | null
  models?: ChatModel[]
  permissionMode?: string | null
  contextTokens?: number
  contextWindow?: number
  tasks?: Record<string, ChatTask>
}

/** What the phone shows about a chat's setup and progress. */
export type RelayChatMeta = {
  model: string
  models: { value: string; name: string }[]
  mode: string
  modes: string[]
  /** Share of the context window in use, 0–100; null when unknown. */
  context: number | null
  tasks: { description: string; agent: string; status: string }[]
  todos: { content: string; status: string }[]
}

/** A project's chat tabs, so the phone can open any of them or start a new one. */
export type RelayProject = {
  id: string
  name: string
  chats: { id: string; title: string; agent: string; running: boolean; busy: boolean }[]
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
        | {
            type: 'tool'
            name: string
            summary: string
            state: string
            /** The command, or the edit as diff lines; what the person checks before trusting it. */
            detail?: string
            /** The end of what it returned. */
            output?: string
          }
      )[]
    }

export type RelayPending = { requestId: string; toolName: string; title: string; detail: string }

/** Items a snapshot carries; older ones stay on the desktop. */
const SNAPSHOT_ITEMS = 60
const TEXT_LIMIT = 6000
/** Tool details are the heaviest part of a snapshot; only the latest tools carry them. */
const DETAILED_TOOLS = 12
const DETAIL_LIMIT = 1500

const AGENT_NAMES: Record<string, string> = {
  claude: 'Claude',
  hermes: 'Hermes',
  grok: 'Grok',
  antigravity: 'Antigravity',
  kimi: 'Kimi',
  codex: 'Codex',
}

/** Agents a phone can open as a chat. */
const PHONE_CHAT_AGENTS = new Set(['claude', 'codex', 'antigravity', 'grok', 'kimi', 'hermes'])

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
        const title = tabDisplayName(project, terminal, tab)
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
  /** The title of a chat outside projects (a Hermes agent), or null for any other chat. */
  assistantTitle: (id: string) => string | null,
): RelayChatSummary[] {
  const out: RelayChatSummary[] = []
  for (const [id, chat] of Object.entries(chats)) {
    if (chat.generation === null && !chat.items.length) continue
    const place = locateTab(projects, id)
    const assistantName = place ? null : assistantTitle(id)
    const isAssistant = assistantName !== null
    if (!place && !isAssistant) continue
    out.push({
      id,
      projectId: place?.projectId ?? null,
      assistant: isAssistant,
      title: assistantName ?? place?.title ?? AGENT_NAMES[chat.agent] ?? chat.agent,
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

function tail(text: string, limit: number): string {
  return text.length > limit ? `…${text.slice(-limit)}` : text
}

/** What a tool call did, for the phone to unfold: the command or the diff of an edit. */
function toolDetail(name: string, input: Record<string, unknown>): string {
  if (typeof input.command === 'string') return clip(input.command, DETAIL_LIMIT)
  const diff = toolDiff(name, input)
  if (diff) {
    const marks = { add: '+', remove: '-', context: ' ' } as const
    return clip(diff.map((line) => `${marks[line.kind]} ${line.text}`).join('\n'), DETAIL_LIMIT)
  }
  const text = JSON.stringify(input, null, 2)
  return text === '{}' ? '' : clip(text, DETAIL_LIMIT)
}

/** Every chat tab of each project, running or not. */
export function projectChats(projects: Project[], chats: Record<string, ChatLike>): RelayProject[] {
  return projects.flatMap((project) => {
    const list = project.terminals
      .filter((terminal) => !terminal.disabled && !terminal.gsdSyncViewer)
      .flatMap((terminal) =>
        terminal.tabs
          .filter((tab) => PHONE_CHAT_AGENTS.has(tab.type) && tab.view !== 'terminal')
          .map((tab) => {
            const chat = chats[tab.id]
            return {
              id: tab.id,
              title: tabDisplayName(project, terminal, tab),
              agent: tab.type,
              running: Boolean(chat && chat.generation !== null),
              busy: chat?.busy ?? false,
            }
          }),
      )
    return list.length ? [{ id: project.id, name: project.name, chats: list }] : []
  })
}

/** The chat's model, mode, context and the agents and plan it is working through. */
export function chatMeta(chat: ChatLike): RelayChatMeta {
  const models = chat.models ?? []
  const window = chat.contextWindow ?? 0
  return {
    model: chat.modelChoice || chat.activeModel || '',
    models: models.map((model) => ({ value: model.value, name: model.displayName })),
    mode: chat.permissionMode ?? 'default',
    modes: modesFor(
      chat.agent,
      models.some((model) => model.supportsAutoMode),
    ),
    context: window ? Math.min(100, Math.round(((chat.contextTokens ?? 0) / window) * 100)) : null,
    tasks: Object.values(chat.tasks ?? {})
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 8)
      .map((task) => ({
        description: clip(task.description || task.agentType, 120),
        agent: task.model || task.agentType,
        status: task.status,
      })),
    todos: latestTodos(chat.items as unknown as ChatItem[]).map((todo) => ({
      content: clip(todo.content, 200),
      status: todo.status,
    })),
  }
}

/** One chat as the phone draws it: recent turns, tool lines and open permission prompts. */
export function chatSnapshot(
  chat: ChatLike,
  cwd: string,
): { items: RelayItem[]; pending: RelayPending[] } {
  const items: RelayItem[] = []
  const recent = chat.items.slice(-SNAPSHOT_ITEMS)
  // The ids of the latest tool calls, which carry their details.
  const detailed = new Set(
    recent
      .flatMap((item) =>
        item.kind === 'assistant' && !item.parentToolUseId
          ? ((item.blocks as Record<string, unknown>[] | undefined) ?? [])
              .filter((block) => block?.type === 'tool_use')
              .map((block) => String(block.id ?? ''))
          : [],
      )
      .slice(-DETAILED_TOOLS),
  )
  for (const item of recent) {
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
          const withDetail = detailed.has(String(block.id ?? ''))
          const detail = withDetail
            ? toolDetail(String(block.name ?? ''), (block.input as Record<string, unknown>) ?? {})
            : ''
          const output = withDetail && result?.content ? tail(result.content, DETAIL_LIMIT) : ''
          blocks.push({
            type: 'tool',
            name: summary.label,
            summary: clip(summary.target ?? '', 160),
            state: result ? (result.isError ? 'error' : 'done') : chat.busy ? 'running' : 'stopped',
            ...(detail ? { detail } : {}),
            ...(output ? { output } : {}),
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
