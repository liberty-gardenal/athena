/**
 * Claude Code stream-json protocol, reduced into chat state.
 *
 * Pure and framework-free: the store feeds it raw events from `claude -p --output-format
 * stream-json --include-partial-messages --permission-prompt-tool stdio` and renders the result.
 */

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

export type ChatImage = { mediaType: string; data: string }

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

export type ChatNoticeCode = 'interrupted' | 'compacted' | 'exited' | 'apiRetry' | 'command'

export type ChatToolResult = { content: string; isError: boolean }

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
}

export type ChatCommand = { name: string; description: string; argumentHint?: string }

export type ChatAccount = { email?: string; subscriptionType?: string }

export type ChatStatus = 'idle' | 'starting' | 'ready' | 'exited' | 'error'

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
  costUsd: number
  /** Message id of the assistant message that is streaming right now. */
  streamingId: string | null
  /** Last lines Claude wrote outside the protocol (stderr, a shell banner). */
  log: string[]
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
    costUsd: 0,
    streamingId: null,
    log: [],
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
    if (!fromHistory || parentToolUseId) return next
    return appendUserText(next, content, [], str(raw.uuid))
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
          [id]: { content: toolResultText(block.content), isError: block.is_error === true },
        },
      }
    } else if (block.type === 'text' && fromHistory && !parentToolUseId) {
      texts.push(str(block.text))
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
        next = { ...next, streamingId: id }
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
    case 'init':
      return {
        ...state,
        status: 'ready',
        sessionId: str(raw.session_id) || state.sessionId,
        activeModel: str(raw.model) || state.activeModel,
        permissionMode: str(raw.permissionMode) || state.permissionMode,
      }
    case 'status': {
      const mode = str(raw.permissionMode)
      return mode ? { ...state, permissionMode: mode } : state
    }
    case 'compact_boundary':
      return pushNotice(state, 'info', '', 'compacted')
    case 'api_retry':
      return pushNotice(state, 'error', str(raw.error) || str(raw.message), 'apiRetry')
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
      return applyUserMessage(state, event, false)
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
    else if (entry.type === 'assistant') next = applyAssistantMessage(next, entry)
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
  const content: Json[] = images.map((image) => ({
    type: 'image',
    source: { type: 'base64', media_type: image.mediaType, data: image.data },
  }))
  if (text.trim()) content.push({ type: 'text', text })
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
  if (args.includes('--dangerously-skip-permissions')) return 'bypassPermissions'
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
