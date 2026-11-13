/**
 * Claude Code stream-json protocol, reduced into chat state.
 *
 * Pure and framework-free: the store feeds it raw events from `claude -p --output-format
 * stream-json --include-partial-messages --permission-prompt-tool stdio` and renders the result.
 */

import { messageContent } from './imageTokens'

export type ChatTextBlock = { type: 'text'; text: string }
export type ChatThinkingBlock = { type: 'thinking'; text: string }
export type ChatToolBlock = {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
  /** Raw JSON while the input is still streaming in. */
  partialInput?: string
}
export type ChatBlock = ChatTextBlock | ChatThinkingBlock | ChatToolBlock

export type ChatImage = {
  mediaType: string
  data: string
  /** The name its token carries in the text (`Image 1`), when it was attached in the composer. */
  label?: string
}

export type ChatUserItem = { kind: 'user'; id: string; text: string; images: ChatImage[] }
export type ChatAssistantItem = {
  kind: 'assistant'
  id: string
  blocks: ChatBlock[]
  /** How many blocks already arrived as final `assistant` events. */
  finalized: number
  streaming: boolean
  /** Set for messages a subagent (Task tool) produced; those render under their tool card. */
  parentToolUseId: string | null
}
export type ChatNoticeItem = {
  kind: 'notice'
  id: string
  tone: 'info' | 'error'
  /** Message key the view translates; `text` is shown verbatim when no key fits. */
  code?: ChatNoticeCode
  text: string
}
export type ChatResultItem = {
  kind: 'result'
  id: string
  durationMs: number
  isError: boolean
  text: string
}
export type ChatItem = ChatUserItem | ChatAssistantItem | ChatNoticeItem | ChatResultItem

export type ChatNoticeCode =
  | 'interrupted'
  | 'compacted'
  | 'autoCompact'
  | 'exited'
  | 'apiRetry'
  | 'command'
  | 'reconnecting'
  | 'cousinTask'

export type ChatToolResult = {
  content: string
  isError: boolean
  /** Images the tool returned (a Read of a PNG, a screenshot); absent when there are none. */
  images?: ChatImage[]
}

export type ChatPermissionSuggestion = {
  type: string
  mode?: string
  destination?: string
  [key: string]: unknown
}

export type ChatPermissionRequest = {
  requestId: string
  toolName: string
  displayName?: string
  input: Record<string, unknown>
  description?: string
  title?: string
  decisionReason?: string
  blockedPath?: string
  toolUseId?: string
  suggestions: ChatPermissionSuggestion[]
}

export type ChatModel = {
  value: string
  displayName: string
  description?: string
  supportsAutoMode?: boolean
  /** Effort levels the model accepts, such as `low` … `max`. Empty when it has none. */
  effortLevels?: string[]
}

export type ChatMcpServer = { name: string; status: string }

export type ChatCommand = { name: string; description: string; argumentHint?: string }

export type ChatAccount = { email?: string; subscriptionType?: string }

export type ChatStatus = 'idle' | 'starting' | 'ready' | 'exited' | 'error'

export type ChatTaskStatus = 'running' | 'completed' | 'failed' | 'stopped'

/** A subagent the lead started with its Agent (Task) tool, keyed by that tool call's id. */
export type ChatTask = {
  id: string
  /** The CLI's own task id; `task_updated` only carries this one. */
  taskId: string | null
  /** Tool call of the agent that started this one, for nested agents; null for the lead. */
  parentId: string | null
  description: string
  agentType: string
  prompt: string
  status: ChatTaskStatus
  background: boolean
  startedAt: number
  endedAt: number | null
  tokens: number
  toolUses: number
  durationMs: number
  /** What it is doing now, as the CLI words it ("Running List entries…"). */
  activity: string
  lastTool: string | null
  summary: string
  /** Model the lead asked for, then the one that actually ran. */
  model: string | null
}

export type ChatState = {
  status: ChatStatus
  error: string | null
  items: ChatItem[]
  toolResults: Record<string, ChatToolResult>
  pending: ChatPermissionRequest[]
  busy: boolean
  sessionId: string | null
  /** Model the CLI reports it is running (full id). */
  activeModel: string | null
  /** Alias the person picked (`default`, `opus`, …); what the picker shows. */
  modelChoice: string
  permissionMode: string
  models: ChatModel[]
  commands: ChatCommand[]
  account: ChatAccount | null
  /** Tokens the last request sent, cache included: how full the context window is. */
  contextTokens: number
  /** Size of the model's context window, as the CLI reports it after a turn. */
  contextWindow: number
  /** Reasoning effort picked in the composer; null keeps the CLI default. */
  effort: string | null
  mcpServers: ChatMcpServer[]
  costUsd: number
  /** Message id of the assistant message that is streaming right now. */
  streamingId: string | null
  /** Last lines Claude wrote outside the protocol (stderr, a shell banner). */
  log: string[]
  /** Subagents of this conversation, by Agent tool call id, in the order they started. */
  tasks: Record<string, ChatTask>
  taskOrder: string[]
}

export const PERMISSION_MODES = [
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'bypassPermissions',
] as const
export type PermissionMode = (typeof PERMISSION_MODES)[number]

const LOG_LINES = 30
export const DEFAULT_CONTEXT_WINDOW = 200_000

export function createChatState(overrides: Partial<ChatState> = {}): ChatState {
  return {
    status: 'idle',
    error: null,
    items: [],
    toolResults: {},
    pending: [],
    busy: false,
    sessionId: null,
    activeModel: null,
    modelChoice: 'default',
    permissionMode: 'default',
    models: [],
    commands: [],
    account: null,
    contextTokens: 0,
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    effort: null,
    mcpServers: [],
    costUsd: 0,
    streamingId: null,
    log: [],
    tasks: {},
    taskOrder: [],
    ...overrides,
  }
}

type Json = Record<string, unknown>

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

let localCounter = 0
/** Tool names Claude Code has used for starting a subagent. */
const AGENT_TOOLS = new Set(['Agent', 'Task'])

function upsertTask(
  state: ChatState,
  id: string,
  update: (task: ChatTask) => ChatTask,
  seed?: Partial<ChatTask>,
): ChatState {
  const existing = state.tasks[id]
  const base: ChatTask = existing ?? {
    id,
    taskId: null,
    parentId: null,
    description: '',
    agentType: '',
    prompt: '',
    status: 'running',
    background: false,
    startedAt: Date.now(),
    endedAt: null,
    tokens: 0,
    toolUses: 0,
    durationMs: 0,
    activity: '',
    lastTool: null,
    summary: '',
    model: null,
    ...seed,
  }
  return {
    ...state,
    tasks: { ...state.tasks, [id]: update(base) },
    taskOrder: existing ? state.taskOrder : [...state.taskOrder, id],
  }
}

function taskStatus(value: unknown, fallback: ChatTaskStatus): ChatTaskStatus {
  switch (value) {
    case 'completed':
    case 'failed':
    case 'stopped':
    case 'running':
      return value
    case 'killed':
    case 'cancelled':
      return 'stopped'
    default:
      return fallback
  }
}

/** Usage the CLI reports for a task: `{ total_tokens, tool_uses, duration_ms }`. */
function withTaskUsage(task: ChatTask, usage: unknown): ChatTask {
  if (!isObject(usage)) return task
  return {
    ...task,
    tokens: num(usage.total_tokens) || task.tokens,
    toolUses: num(usage.tool_uses) || task.toolUses,
    durationMs: num(usage.duration_ms) || task.durationMs,
  }
}

function applyTaskEvent(state: ChatState, raw: Json): ChatState {
  const toolUseId = str(raw.tool_use_id)
  const taskId = str(raw.task_id)
  const id =
    toolUseId || state.taskOrder.find((key) => taskId && state.tasks[key]?.taskId === taskId) || ''
  if (!id) return state
  // The CLI reports background shell commands and monitors as tasks too; only agents belong on
  // the map. An agent is known from its Agent tool call, or says so in `task_type`.
  const agentTask = /agent/.test(str(raw.task_type)) || Boolean(str(raw.subagent_type))
  if (!state.tasks[id] && !(raw.subtype === 'task_started' && agentTask)) return state
  switch (raw.subtype) {
    case 'task_started':
      return upsertTask(state, id, (task) => ({
        ...task,
        taskId: taskId || task.taskId,
        description: str(raw.description) || task.description,
        agentType: str(raw.subagent_type) || task.agentType,
        prompt: str(raw.prompt) || task.prompt,
        background: raw.is_backgrounded === true,
        status: 'running',
      }))
    case 'task_progress':
      return upsertTask(state, id, (task) => ({
        ...withTaskUsage(task, raw.usage),
        taskId: taskId || task.taskId,
        activity: str(raw.description) || task.activity,
        lastTool: str(raw.last_tool_name) || task.lastTool,
      }))
    case 'task_updated': {
      const patch = isObject(raw.patch) ? raw.patch : {}
      return upsertTask(state, id, (task) => {
        const status = taskStatus(patch.status, task.status)
        return {
          ...task,
          status,
          endedAt: status === 'running' ? null : num(patch.end_time) || task.endedAt || Date.now(),
        }
      })
    }
    case 'task_notification':
      return upsertTask(state, id, (task) => {
        const status = taskStatus(raw.status, 'completed')
        return {
          ...withTaskUsage(task, raw.usage),
          status,
          summary: str(raw.summary) || task.summary,
          endedAt: status === 'running' ? null : task.endedAt || Date.now(),
        }
      })
    default:
      return state
  }
}

const TASK_NOTIFICATION = /<task-notification>([\s\S]*?)<\/task-notification>/g

function notificationTag(body: string, name: string): string {
  return new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body)?.[1]?.trim() ?? ''
}

function taskByCliId(state: ChatState, taskId: string): string | undefined {
  return taskId ? state.taskOrder.find((key) => state.tasks[key]?.taskId === taskId) : undefined
}

/**
 * The end of a background agent reaches the lead as a user turn carrying
 * `<task-notification>…<tool-use-id>…<status>completed</status>…`, live and in the transcript.
 * Each one closes its task; what is left of the text is what the person actually wrote.
 */
function applyTaskNotifications(
  state: ChatState,
  text: string,
): { state: ChatState; rest: string } {
  if (!text.includes('<task-notification>')) return { state, rest: text }
  let next = state
  for (const match of text.matchAll(TASK_NOTIFICATION)) {
    const body = match[1]
    const toolUseId = notificationTag(body, 'tool-use-id')
    const id = next.tasks[toolUseId]
      ? toolUseId
      : taskByCliId(next, notificationTag(body, 'task-id'))
    if (!id) continue
    const status = taskStatus(notificationTag(body, 'status'), 'completed')
    next = upsertTask(next, id, (task) => ({
      ...task,
      status,
      summary: notificationTag(body, 'summary') || task.summary,
      endedAt: status === 'running' ? null : task.endedAt || Date.now(),
    }))
  }
  return { state: next, rest: text.replace(TASK_NOTIFICATION, '').trim() }
}

/** Every agent still marked running ends: its CLI process is gone, so nothing will report it. */
export function stopRunningTasks<T extends ChatState>(state: T, at: number = Date.now()): T {
  if (!state.taskOrder.some((id) => state.tasks[id]?.status === 'running')) return state
  const tasks = { ...state.tasks }
  for (const id of state.taskOrder) {
    const task = tasks[id]
    if (task?.status === 'running') tasks[id] = { ...task, status: 'stopped', endedAt: at }
  }
  return { ...state, tasks }
}

/** An Agent tool call in a message: the subagent exists from here, before the CLI says so. */
function noteAgentCalls(state: ChatState, blocks: ChatBlock[], parentId: string | null): ChatState {
  let next = state
  for (const block of blocks) {
    // The lead stopping a background agent ends it, and so does a "No task found" answer:
    // either way it is not running any more.
    if (block.type === 'tool_use' && block.name === 'TaskStop') {
      const id = taskByCliId(next, str(block.input.task_id) || str(block.input.shell_id))
      if (id && next.tasks[id].status === 'running') {
        next = upsertTask(next, id, (task) => ({ ...task, status: 'stopped', endedAt: Date.now() }))
      }
      continue
    }
    // A task handed to a cousin agent (Codex, Kimi, Antigravity) through the athena-cousins
    // server draws on the map like a subagent; its tool result ends it.
    if (block.type === 'tool_use' && block.id && /__cousin_run$/.test(block.name)) {
      const input = block.input
      const cousin = str(input.agent) || 'cousin'
      next = upsertTask(
        next,
        block.id,
        (task) => ({
          ...task,
          description: task.description || str(input.task).split('\n')[0].slice(0, 80),
          agentType: cousin,
          prompt: task.prompt || str(input.task),
          model: cousin,
        }),
        { parentId },
      )
      continue
    }
    if (block.type !== 'tool_use' || !AGENT_TOOLS.has(block.name) || !block.id) continue
    const input = block.input
    next = upsertTask(
      next,
      block.id,
      (task) => ({
        ...task,
        description: task.description || str(input.description),
        agentType: task.agentType || str(input.subagent_type) || 'general-purpose',
        prompt: task.prompt || str(input.prompt),
        model: task.model || str(input.model) || null,
        background: task.background || input.run_in_background === true,
      }),
      { parentId },
    )
  }
  return next
}

/** What the Agent tool returns when its subagent ends: model, tokens and time of the whole run. */
function applyAgentResult(
  state: ChatState,
  id: string,
  isError: boolean,
  meta: unknown,
): ChatState {
  if (!state.tasks[id]) return state
  return upsertTask(state, id, (task) => {
    const info = isObject(meta) ? meta : {}
    const running = info.status === 'async_launched' || task.background
    const status = running
      ? task.status
      : isError
        ? 'failed'
        : taskStatus(info.status, task.status === 'running' ? 'completed' : task.status)
    return {
      ...task,
      status,
      // A background launch names the CLI's id for the agent; its notification uses that id.
      taskId: task.taskId || str(info.agentId) || null,
      model: str(info.resolvedModel) || task.model,
      tokens: num(info.totalTokens) || task.tokens,
      durationMs: num(info.totalDurationMs) || task.durationMs,
      toolUses: num(info.totalToolUseCount) || task.toolUses,
      endedAt: status === 'running' ? null : task.endedAt || Date.now(),
    }
  })
}

export function localId(prefix: string): string {
  localCounter += 1
  return `${prefix}-${Date.now().toString(36)}-${localCounter}`
}

/** Tool result content is a string or a list of blocks; only the text is shown. */
export function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (!isObject(block)) return ''
      if (block.type === 'text') return str(block.text)
      if (block.type === 'image') return '[image]'
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

/**
 * Images inside a tool result: the Messages API shape (`source.data`) and the raw MCP shape
 * (`data` + `mimeType`), which some agents pass through unchanged.
 */
export function toolResultImages(content: unknown): ChatImage[] {
  if (!Array.isArray(content)) return []
  const images: ChatImage[] = []
  for (const block of content) {
    if (!isObject(block) || block.type !== 'image') continue
    const source = isObject(block.source) ? block.source : null
    const data = source && source.type === 'base64' ? str(source.data) : str(block.data)
    if (!data) continue
    const mediaType = (source ? str(source.media_type) : str(block.mimeType)) || 'image/png'
    images.push({ mediaType, data })
  }
  return images
}

/** A tool result as the chat keeps it. */
export function chatToolResult(content: unknown, isError: boolean): ChatToolResult {
  const images = toolResultImages(content)
  return images.length
    ? { content: toolResultText(content), isError, images }
    : { content: toolResultText(content), isError }
}

/**
 * Every block keeps its slot, even a kind the chat does not draw (redacted thinking, server tool
 * results): stream indices and final blocks are matched by position, so dropping one would shift
 * the rest and duplicate text. An empty text block renders as nothing.
 */
function normalizeBlock(raw: unknown): ChatBlock | null {
  if (!isObject(raw)) return null
  if (raw.type === 'text') return { type: 'text', text: str(raw.text) }
  if (raw.type === 'thinking') return { type: 'thinking', text: str(raw.thinking) }
  if (raw.type === 'tool_use' || raw.type === 'server_tool_use') {
    return {
      type: 'tool_use',
      id: str(raw.id),
      name: str(raw.name),
      input: isObject(raw.input) ? raw.input : {},
    }
  }
  return { type: 'text', text: '' }
}

function replaceItem(state: ChatState, index: number, item: ChatItem): ChatItem[] {
  const items = state.items.slice()
  items[index] = item
  return items
}

function findAssistant(state: ChatState, id: string): number {
  for (let i = state.items.length - 1; i >= 0; i--) {
    const item = state.items[i]
    if (item.kind === 'assistant' && item.id === id) return i
  }
  return -1
}

function upsertAssistant(
  state: ChatState,
  id: string,
  parentToolUseId: string | null,
  fn: (item: ChatAssistantItem) => ChatAssistantItem,
): ChatState {
  const index = findAssistant(state, id)
  if (index >= 0) {
    return {
      ...state,
      items: replaceItem(state, index, fn(state.items[index] as ChatAssistantItem)),
    }
  }
  const fresh: ChatAssistantItem = {
    kind: 'assistant',
    id,
    blocks: [],
    finalized: 0,
    streaming: false,
    parentToolUseId,
  }
  return { ...state, items: [...state.items, fn(fresh)] }
}

function pushNotice(
  state: ChatState,
  tone: 'info' | 'error',
  text: string,
  code?: ChatNoticeCode,
): ChatState {
  return {
    ...state,
    items: [...state.items, { kind: 'notice', id: localId('n'), tone, text, code }],
  }
}

/** Text Claude Code wraps around slash command echoes and local output. */
function unwrapCommandText(text: string): { text: string; notice: boolean } | null {
  const name = /<command-name>([^<]*)<\/command-name>/.exec(text)
  if (name) {
    const args = /<command-args>([^<]*)<\/command-args>/.exec(text)
    return { text: `${name[1].trim()} ${args?.[1]?.trim() ?? ''}`.trim(), notice: false }
  }
  const stdout = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(text)
  if (stdout) return { text: stdout[1].trim(), notice: true }
  if (/<(local-command-caveat|system-reminder)>/.test(text)) return { text: '', notice: true }
  return null
}

function applyUserMessage(state: ChatState, raw: Json, fromHistory: boolean): ChatState {
  const message = isObject(raw.message) ? raw.message : null
  if (!message) return state
  const content = message.content
  const parentToolUseId = str(raw.parent_tool_use_id) || null
  let next = state

  if (typeof content === 'string') {
    const noted = applyTaskNotifications(next, content)
    next = noted.state
    if (!fromHistory || parentToolUseId || !noted.rest) return next
    return appendUserText(next, noted.rest, [], str(raw.uuid))
  }
  if (!Array.isArray(content)) return next

  const texts: string[] = []
  const images: ChatImage[] = []
  for (const block of content) {
    if (!isObject(block)) continue
    if (block.type === 'tool_result') {
      const id = str(block.tool_use_id)
      if (!id) continue
      next = {
        ...next,
        toolResults: {
          ...next.toolResults,
          [id]: chatToolResult(block.content, block.is_error === true),
        },
      }
      next = applyAgentResult(
        next,
        id,
        block.is_error === true,
        raw.tool_use_result ?? raw.toolUseResult,
      )
    } else if (block.type === 'text') {
      const noted = applyTaskNotifications(next, str(block.text))
      next = noted.state
      if (fromHistory && !parentToolUseId && noted.rest) texts.push(noted.rest)
    } else if (block.type === 'image' && fromHistory && !parentToolUseId) {
      const source = isObject(block.source) ? block.source : null
      if (source && source.type === 'base64') {
        images.push({ mediaType: str(source.media_type), data: str(source.data) })
      }
    }
  }
  if (texts.length || images.length) {
    next = appendUserText(next, texts.join('\n\n'), images, str(raw.uuid))
  }
  return next
}

function appendUserText(
  state: ChatState,
  text: string,
  images: ChatImage[],
  uuid: string,
): ChatState {
  if (text.startsWith('[Request interrupted by user')) {
    return pushNotice(state, 'info', text, 'interrupted')
  }
  const command = unwrapCommandText(text)
  if (command) {
    if (!command.text) return state
    return command.notice
      ? pushNotice(state, 'info', command.text, 'command')
      : {
          ...state,
          items: [
            ...state.items,
            { kind: 'user', id: uuid || localId('u'), text: command.text, images: [] },
          ],
        }
  }
  return {
    ...state,
    items: [...state.items, { kind: 'user', id: uuid || localId('u'), text, images }],
  }
}

function applyAssistantMessage(state: ChatState, raw: Json): ChatState {
  const message = isObject(raw.message) ? raw.message : null
  if (!message) return state
  const id = str(message.id) || str(raw.uuid) || localId('a')
  const parentToolUseId = str(raw.parent_tool_use_id) || null
  const blocks = (Array.isArray(message.content) ? message.content : [])
    .map(normalizeBlock)
    .filter((block): block is ChatBlock => block !== null)
  let next = upsertAssistant(state, id, parentToolUseId, (item) => {
    const merged = item.blocks.slice()
    let finalized = item.finalized
    for (const block of blocks) {
      merged[finalized] = block
      finalized += 1
    }
    return { ...item, blocks: merged, finalized }
  })
  next = noteAgentCalls(next, blocks, parentToolUseId)
  if (isObject(message.usage) && !parentToolUseId) {
    next = { ...next, contextTokens: contextTokensOf(message.usage) || next.contextTokens }
  }
  if (typeof message.model === 'string' && message.model && !parentToolUseId) {
    next = { ...next, activeModel: message.model }
  }
  return next
}

function contextTokensOf(usage: Json): number {
  return (
    num(usage.input_tokens) +
    num(usage.cache_read_input_tokens) +
    num(usage.cache_creation_input_tokens)
  )
}

function applyStreamEvent(state: ChatState, raw: Json): ChatState {
  const event = isObject(raw.event) ? raw.event : null
  if (!event) return state
  const parentToolUseId = str(raw.parent_tool_use_id) || null

  switch (event.type) {
    case 'message_start': {
      const message = isObject(event.message) ? event.message : {}
      const id = str(message.id) || localId('a')
      let next = upsertAssistant(state, id, parentToolUseId, (item) => ({
        ...item,
        streaming: true,
      }))
      if (!parentToolUseId) {
        // A turn the CLI starts by itself (a background agent's notice, `/loop`, a scheduled
        // wake-up) never went through `send`; the lead answering is what makes the chat busy.
        // A resumed conversation redrawn from history is not a turn: no result will end it.
        next = { ...next, streamingId: id, busy: raw.athena_replay === true ? state.busy : true }
        if (isObject(message.usage))
          next = { ...next, contextTokens: contextTokensOf(message.usage) }
      }
      return next
    }
    case 'content_block_start': {
      if (parentToolUseId || !state.streamingId) return state
      const index = num(event.index)
      const block = normalizeBlock(event.content_block)
      if (!block) return state
      const seeded: ChatBlock = block.type === 'tool_use' ? { ...block, partialInput: '' } : block
      return upsertAssistant(state, state.streamingId, null, (item) => {
        if (index < item.finalized) return item
        const blocks = item.blocks.slice()
        blocks[index] = seeded
        return { ...item, blocks }
      })
    }
    case 'content_block_delta': {
      if (parentToolUseId || !state.streamingId) return state
      const index = num(event.index)
      const delta = isObject(event.delta) ? event.delta : {}
      return upsertAssistant(state, state.streamingId, null, (item) => {
        const current = item.blocks[index]
        if (!current || index < item.finalized) return item
        let updated: ChatBlock
        if (delta.type === 'text_delta' && current.type === 'text') {
          updated = { ...current, text: current.text + str(delta.text) }
        } else if (delta.type === 'thinking_delta' && current.type === 'thinking') {
          updated = { ...current, text: current.text + str(delta.thinking) }
        } else if (delta.type === 'input_json_delta' && current.type === 'tool_use') {
          updated = {
            ...current,
            partialInput: (current.partialInput ?? '') + str(delta.partial_json),
          }
        } else {
          return item
        }
        const blocks = item.blocks.slice()
        blocks[index] = updated
        return { ...item, blocks }
      })
    }
    case 'message_stop': {
      if (parentToolUseId || !state.streamingId) return state
      const id = state.streamingId
      return {
        ...upsertAssistant(state, id, null, (item) => ({ ...item, streaming: false })),
        streamingId: null,
      }
    }
    default:
      return state
  }
}

function applySystem(state: ChatState, raw: Json): ChatState {
  switch (raw.subtype) {
    case 'init': {
      const model = str(raw.model) || state.activeModel
      return {
        ...state,
        status: 'ready',
        sessionId: str(raw.session_id) || state.sessionId,
        activeModel: model,
        permissionMode: str(raw.permissionMode) || state.permissionMode,
        mcpServers: Array.isArray(raw.mcp_servers)
          ? raw.mcp_servers
              .filter(isObject)
              .map((server) => ({ name: str(server.name), status: str(server.status) }))
              .filter((server) => server.name)
          : state.mcpServers,
        // A 1M-context model says so in its id; the exact size arrives with the first result.
        contextWindow: model && /\[1m\]/i.test(model) ? 1_000_000 : state.contextWindow,
      }
    }
    case 'context_usage':
      // Agents that report usage apart from their messages (Codex) set the context meter directly.
      return {
        ...state,
        contextTokens: num(raw.tokens) || state.contextTokens,
        contextWindow: num(raw.window) || state.contextWindow,
      }
    case 'status': {
      const mode = str(raw.permissionMode)
      return mode ? { ...state, permissionMode: mode } : state
    }
    case 'compact_boundary':
      return pushNotice(state, 'info', '', 'compacted')
    case 'api_retry':
      return pushNotice(state, 'error', str(raw.error) || str(raw.message), 'apiRetry')
    case 'task_started':
    case 'task_progress':
    case 'task_updated':
    case 'task_notification':
      return applyTaskEvent(state, raw)
    default:
      return state
  }
}

function applyControlRequest(state: ChatState, raw: Json): ChatState {
  const request = isObject(raw.request) ? raw.request : null
  const requestId = str(raw.request_id)
  if (!request || !requestId || request.subtype !== 'can_use_tool') return state
  const pending: ChatPermissionRequest = {
    requestId,
    toolName: str(request.tool_name),
    displayName: str(request.display_name) || undefined,
    input: isObject(request.input) ? request.input : {},
    description: str(request.description) || undefined,
    title: str(request.title) || undefined,
    decisionReason: str(request.decision_reason) || undefined,
    blockedPath: str(request.blocked_path) || undefined,
    toolUseId: str(request.tool_use_id) || undefined,
    suggestions: Array.isArray(request.permission_suggestions)
      ? (request.permission_suggestions.filter(isObject) as ChatPermissionSuggestion[])
      : [],
  }
  return {
    ...state,
    pending: [...state.pending.filter((p) => p.requestId !== requestId), pending],
  }
}

function applyControlResponse(state: ChatState, raw: Json): ChatState {
  const response = isObject(raw.response) ? raw.response : null
  if (!response) return state
  const requestId = str(response.request_id)
  if (response.subtype === 'error') {
    return pushNotice(state, 'error', str(response.error))
  }
  if (!requestId.startsWith('athena-init-')) return state
  const payload = isObject(response.response) ? response.response : {}
  const models = Array.isArray(payload.models)
    ? payload.models.filter(isObject).map((m) => ({
        value: str(m.value),
        displayName: str(m.displayName) || str(m.value),
        description: str(m.description) || undefined,
        supportsAutoMode: m.supportsAutoMode === true,
        effortLevels: Array.isArray(m.supportedEffortLevels)
          ? m.supportedEffortLevels.filter((level): level is string => typeof level === 'string')
          : [],
      }))
    : state.models
  const commands = Array.isArray(payload.commands)
    ? payload.commands.filter(isObject).map((c) => ({
        name: str(c.name),
        description: str(c.description),
        argumentHint: str(c.argumentHint) || undefined,
      }))
    : state.commands
  const account = isObject(payload.account)
    ? {
        email: str(payload.account.email) || undefined,
        subscriptionType: str(payload.account.subscriptionType) || undefined,
      }
    : state.account
  return { ...state, status: 'ready', models, commands, account }
}

/** The largest context window among the models a turn used (subagents may use smaller ones). */
function contextWindowOf(modelUsage: unknown): number {
  if (!isObject(modelUsage)) return 0
  return Object.values(modelUsage).reduce<number>(
    (largest, usage) => (isObject(usage) ? Math.max(largest, num(usage.contextWindow)) : largest),
    0,
  )
}

/** Share of the context window in use, from 0 to 1. */
export function contextUsage(state: Pick<ChatState, 'contextTokens' | 'contextWindow'>): number {
  if (!state.contextWindow) return 0
  return Math.min(1, Math.max(0, state.contextTokens / state.contextWindow))
}

function applyResult(state: ChatState, raw: Json): ChatState {
  const isError = raw.is_error === true || (str(raw.subtype) !== '' && raw.subtype !== 'success')
  const text = isError
    ? str(raw.result) || (Array.isArray(raw.errors) ? raw.errors.join('\n') : '')
    : ''
  const finished: ChatResultItem = {
    kind: 'result',
    id: str(raw.uuid) || localId('r'),
    durationMs: num(raw.duration_ms),
    isError,
    text,
  }
  // A turn that ended (cancelled, errored) never answers the prompts it left open.
  return {
    ...state,
    busy: false,
    pending: [],
    streamingId: null,
    contextWindow: contextWindowOf(raw.modelUsage) || state.contextWindow,
    costUsd: state.costUsd + num(raw.total_cost_usd),
    items: [
      ...state.items.map((item) =>
        item.kind === 'assistant' && item.streaming ? { ...item, streaming: false } : item,
      ),
      finished,
    ],
  }
}

/** Applies one stream-json event from Claude. Unknown events leave the state untouched. */
export function reduceChatEvent(state: ChatState, event: unknown): ChatState {
  if (!isObject(event)) return state
  switch (event.type) {
    case 'system':
      return applySystem(state, event)
    case 'stream_event':
      return applyStreamEvent(state, event)
    case 'assistant':
      return applyAssistantMessage(state, event)
    case 'user':
      // ACP agents replay a loaded conversation's user turns; those draw like history.
      return applyUserMessage(state, event, event.athena_replay === true)
    case 'result':
      return applyResult(state, event)
    case 'control_request':
      return applyControlRequest(state, event)
    case 'control_cancel_request': {
      const requestId = str(event.request_id)
      return { ...state, pending: state.pending.filter((p) => p.requestId !== requestId) }
    }
    case 'control_response':
      return applyControlResponse(state, event)
    default:
      return state
  }
}

/** Rebuilds the visible conversation from transcript entries (`~/.claude/projects/…jsonl`). */
export function historyToState(state: ChatState, entries: readonly unknown[]): ChatState {
  let next = state
  for (const entry of entries) {
    if (!isObject(entry)) continue
    if (entry.type === 'user') next = applyUserMessage(next, entry, true)
    else if (entry.type === 'assistant') {
      const known = next.taskOrder.length
      next = applyAssistantMessage(next, entry)
      // Agents read back from the transcript started when their message was written.
      const at = Date.parse(str(entry.timestamp))
      if (Number.isFinite(at)) {
        for (const id of next.taskOrder.slice(known)) {
          next = upsertTask(next, id, (task) => ({ ...task, startedAt: at }))
        }
      }
    }
  }
  // A subagent the transcript never answered stopped with the session that ran it; a background
  // one too, since a resumed session is a new process that cannot reach it.
  for (const id of next.taskOrder) {
    const task = next.tasks[id]
    if (task.status === 'running') {
      next = upsertTask(next, id, (t) => ({
        ...t,
        status: 'stopped',
        endedAt: t.startedAt + t.durationMs,
      }))
    }
  }
  return next
}

export function appendLog(state: ChatState, line: string): ChatState {
  const log = [...state.log, line]
  return { ...state, log: log.length > LOG_LINES ? log.slice(-LOG_LINES) : log }
}

export function addLocalUserMessage(
  state: ChatState,
  text: string,
  images: ChatImage[],
): ChatState {
  return {
    ...state,
    busy: true,
    items: [...state.items, { kind: 'user', id: localId('u'), text, images }],
  }
}

export function addNotice(
  state: ChatState,
  tone: 'info' | 'error',
  text: string,
  code?: ChatNoticeCode,
): ChatState {
  return pushNotice(state, tone, text, code)
}

/* ---- outgoing messages ---- */

export function userMessage(text: string, images: ChatImage[]): Json {
  const content = messageContent(text, images)
  return {
    type: 'user',
    message: { role: 'user', content },
    parent_tool_use_id: null,
    session_id: '',
  }
}

export function controlRequest(request: Json): Json {
  return { type: 'control_request', request_id: localId('req'), request }
}

export type PermissionDecision =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown>; updatedPermissions?: unknown[] }
  | { behavior: 'deny'; message: string; interrupt?: boolean }

export function permissionResponse(
  request: ChatPermissionRequest,
  decision: PermissionDecision,
): Json {
  const response =
    decision.behavior === 'allow'
      ? {
          behavior: 'allow',
          updatedInput: decision.updatedInput ?? request.input,
          ...(decision.updatedPermissions?.length
            ? { updatedPermissions: decision.updatedPermissions }
            : {}),
          toolUseID: request.toolUseId,
        }
      : {
          behavior: 'deny',
          message: decision.message,
          ...(decision.interrupt ? { interrupt: true } : {}),
          toolUseID: request.toolUseId,
        }
  return {
    type: 'control_response',
    response: { subtype: 'success', request_id: request.requestId, response },
  }
}

/** The tab's terminal launch args decide the chat's starting mode. */
export function permissionModeFromArgs(args: readonly string[] | undefined): PermissionMode | null {
  if (!args) return null
  if (
    args.includes('--dangerously-skip-permissions') ||
    args.includes('--dangerously-bypass-approvals-and-sandbox')
  )
    return 'bypassPermissions'
  const index = args.indexOf('--permission-mode')
  const value =
    index >= 0
      ? args[index + 1]
      : args.find((a) => a.startsWith('--permission-mode='))?.split('=')[1]
  return (PERMISSION_MODES as readonly string[]).includes(value ?? '')
    ? (value as PermissionMode)
    : null
}

export function modelFromArgs(args: readonly string[] | undefined): string | null {
  if (!args) return null
  const index = args.indexOf('--model')
  if (index >= 0 && args[index + 1]) return args[index + 1]
  return args.find((a) => a.startsWith('--model='))?.split('=')[1] ?? null
}

/** Latest TodoWrite list in the main conversation, for the plan strip above the composer. */
export type ChatTodo = { content: string; status: string; activeForm?: string }
export function latestTodos(items: readonly ChatItem[]): ChatTodo[] {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.kind !== 'assistant' || item.parentToolUseId) continue
    for (let b = item.blocks.length - 1; b >= 0; b--) {
      const block = item.blocks[b]
      if (
        block?.type === 'tool_use' &&
        block.name === 'TodoWrite' &&
        Array.isArray(block.input.todos)
      ) {
        return block.input.todos.filter(isObject).map((todo) => ({
          content: str(todo.content),
          status: str(todo.status),
          activeForm: str(todo.activeForm) || undefined,
        }))
      }
    }
  }
  return []
}
