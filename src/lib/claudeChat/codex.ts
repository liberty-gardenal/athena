/**
 * A client for Codex's app-server (`codex app-server`): JSON-RPC over stdio. It drives the thread (initialize → thread/start or thread/resume → turn/start)
 * and turns Codex's items into the Claude Code events the chat reducer draws, including real
 * approval prompts. Model, effort and mode travel with each turn, so changing them never restarts
 * the process.
 */

import type { AcpDriver } from './acp'
import { type McpControl, parseCodexMcpStatus } from './mcpServers'
import type { PermissionDecision } from './protocol'

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const num = (value: unknown): number => (typeof value === 'number' ? value : 0)

/** Approval prompts reach the chat under this prefix, so answers find their way back. */
const PERMISSION_PREFIX = 'codex:'

export type CodexSettings = { model?: string; effort?: string; permissionMode?: string }

export type CousinTaskOutcome = { ok: boolean; text: string }

export type CodexDriver = AcpDriver & {
  /** Settings are read at every turn: a change needs no restart. */
  liveSettings: true
  compact: () => void
  /**
   * Runs a task a linked Claude chat delegated, in a new thread of this chat, and resolves with
   * Codex's final answer when the turn ends.
   */
  runTask: (content: unknown[], mode: 'read' | 'write') => Promise<CousinTaskOutcome>
  /** Ends a running task as failed (it was interrupted). */
  abortTask: (reason: string) => void
  /** The process is going away: ends the task and every request still waiting. */
  close: (reason: string) => void
  /** No turn is open, so nothing on Codex's side will end one. */
  isIdle: () => boolean
  /** Lists the thread's MCP servers, reloads them and signs in to them. */
  mcp: McpControl
}

type Pending =
  | 'initialize'
  | 'models'
  | 'start'
  | 'resume'
  | 'turn'
  | 'interrupt'
  | 'taskStart'
  | 'taskTurn'
  | 'other'

/** Sandbox and approval policy of each composer mode. */
export function codexPolicy(mode: string | undefined): {
  sandbox: string
  approvalPolicy: string
  sandboxPolicy: Json
} {
  if (mode === 'plan') {
    return {
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    }
  }
  if (mode === 'bypassPermissions') {
    return {
      sandbox: 'danger-full-access',
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    }
  }
  return {
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
    sandboxPolicy: {
      type: 'workspaceWrite',
      writableRoots: [],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  }
}

/** `/bin/zsh -lc 'git status'` reads as `git status`. */
export function codexCommand(command: string): string {
  const match = /^\S*\/(?:ba|z)?sh\s+-l?c\s+([\s\S]+)$/.exec(command.trim())
  if (!match) return command
  const body = match[1].trim()
  const quoted = /^'([\s\S]*)'$/.exec(body) ?? /^"([\s\S]*)"$/.exec(body)
  return quoted ? quoted[1] : body
}

/** A file change as an Edit call: the path and a unified diff the tool card draws. */
export function codexFileChange(changes: unknown): { file_path: string; diff: string } {
  const list = Array.isArray(changes) ? changes.filter(isObject) : []
  const paths = list.map((change) => str(change.path)).filter(Boolean)
  const diff = list
    .map((change) => {
      const text = str(change.diff)
      const kind = isObject(change.kind) ? str(change.kind.type) : ''
      // A new file arrives as its whole content.
      if (kind === 'add' && !/^(@@|\+|-)/m.test(text)) {
        return text
          .split('\n')
          .map((line) => `+${line}`)
          .join('\n')
      }
      return text
    })
    .join('\n@@\n')
  const extra = paths.length > 1 ? ` (+${paths.length - 1})` : ''
  return { file_path: `${paths[0] ?? ''}${extra}`, diff }
}

/** A tool call item as the Claude tool the chat already summarises, or null when it is not one. */
export function codexTool(item: Json): { name: string; input: Json } | null {
  switch (str(item.type)) {
    case 'commandExecution':
      return { name: 'Bash', input: { command: codexCommand(str(item.command)) } }
    case 'fileChange':
      return { name: 'Edit', input: codexFileChange(item.changes) }
    case 'mcpToolCall':
      return {
        name: `mcp__${str(item.server)}__${str(item.tool)}`,
        input: isObject(item.arguments) ? item.arguments : {},
      }
    case 'dynamicToolCall':
      return {
        name: str(item.tool) || 'tool',
        input: isObject(item.arguments) ? item.arguments : {},
      }
    case 'webSearch':
      return { name: 'WebSearch', input: { query: str(item.query) } }
    case 'imageView':
      return { name: 'Read', input: { file_path: str(item.path) } }
    default:
      return null
  }
}

/** A finished tool item's result, as the content of a Claude tool_result. */
function codexToolResult(item: Json): { content: unknown; isError: boolean } {
  const status = str(item.status)
  const failed = status === 'failed' || status === 'declined'
  switch (str(item.type)) {
    case 'commandExecution': {
      const code = typeof item.exitCode === 'number' ? item.exitCode : null
      const output = str(item.aggregatedOutput)
      return {
        content:
          output || (status === 'declined' ? 'declined' : code !== null ? `exit ${code}` : ''),
        isError: failed || (code !== null && code !== 0),
      }
    }
    case 'mcpToolCall': {
      const error = isObject(item.error) ? str(item.error.message) : ''
      if (error) return { content: error, isError: true }
      const result = isObject(item.result) ? item.result : {}
      return { content: Array.isArray(result.content) ? result.content : '', isError: failed }
    }
    default:
      return { content: failed ? status : '', isError: failed }
  }
}

/** Claude content blocks as Codex user input. */
export function codexInput(content: unknown[]): Json[] {
  return content.filter(isObject).flatMap((block): Json[] => {
    if (block.type === 'text' && str(block.text)) {
      return [{ type: 'text', text: str(block.text), text_elements: [] }]
    }
    if (block.type === 'image' && isObject(block.source)) {
      const url = `data:${str(block.source.media_type)};base64,${str(block.source.data)}`
      return [{ type: 'image', url }]
    }
    return []
  })
}

const MCP_STATUS: Record<string, string> = {
  ready: 'connected',
  failed: 'failed',
  starting: 'pending',
}

export function createCodexDriver(options: {
  cwd: string
  sessionId?: string
  settings: () => CodexSettings
  write: (message: Json) => void
  onFatal: (error: string) => void
  /** Config overrides for the thread, such as `mcp_servers.<name>` entries. */
  config?: Json
}): CodexDriver {
  let nextId = 1
  const pending = new Map<number, Pending>()
  const approvals = new Map<string, unknown>()
  /** Tool inputs by item id, so a file approval can show the change it is about. */
  const toolInputs = new Map<string, { name: string; input: Json }>()
  let threadId: string | null = null
  let activeTurnId: string | null = null
  let threadModel = ''
  const queued: Json[][] = []
  const mcp = new Map<string, string>()
  /** The delegated task running now: its input, mode and what Codex has said so far. */
  let task: {
    input: Json[]
    mode: 'read' | 'write'
    finalText: string
    lastText: string
    resolve: (outcome: CousinTaskOutcome) => void
  } | null = null

  const endTask = (outcome: CousinTaskOutcome) => {
    const current = task
    task = null
    current?.resolve(outcome)
  }

  let messageCount = 0
  /** Drawing a resumed thread's history: its messages are not a turn in progress. */
  let replaying = false
  /** A turn/start was sent and its turn has not ended yet. */
  let turnOpen = false
  let streamOpen = false
  let blockIndex = -1
  let blockType: 'text' | 'thinking' | null = null
  const streamed = new Set<string>()
  let planCount = 0

  // Codex omits the `jsonrpc` field but accepts it, and it is what lets Athena's backend pass
  // the message through.
  const send = (message: Json) => options.write({ jsonrpc: '2.0', ...message })

  const request = (method: string, params: Json, kind: Pending) => {
    const id = nextId++
    pending.set(id, kind)
    send({ id, method, params })
  }

  /** Requests whose answer goes to a caller, not into the chat. */
  const calls = new Map<number, { resolve: (result: Json) => void; reject: (e: Error) => void }>()
  const call = (method: string, params?: Json) =>
    new Promise<Json>((resolve, reject) => {
      const id = nextId++
      calls.set(id, { resolve, reject })
      send({ id, method, ...(params ? { params } : {}) })
    })

  const closeStream = (out: unknown[]) => {
    if (!streamOpen) return
    out.push({ type: 'stream_event', event: { type: 'message_stop' } })
    streamOpen = false
    blockIndex = -1
    blockType = null
  }

  const appendDelta = (out: unknown[], type: 'text' | 'thinking', text: string) => {
    if (!text) return
    if (!streamOpen) {
      messageCount += 1
      streamOpen = true
      out.push({
        type: 'stream_event',
        ...(replaying ? { athena_replay: true } : {}),
        event: { type: 'message_start', message: { id: `codex-msg-${threadId}-${messageCount}` } },
      })
    }
    if (blockType !== type) {
      blockIndex += 1
      blockType = type
      out.push({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: blockIndex,
          content_block:
            type === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '' },
        },
      })
    }
    out.push({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: blockIndex,
        delta:
          type === 'text'
            ? { type: 'text_delta', text }
            : { type: 'thinking_delta', thinking: text },
      },
    })
  }

  const toolStarted = (item: Json, out: unknown[]) => {
    const tool = codexTool(item)
    if (!tool) return
    const id = str(item.id)
    toolInputs.set(id, tool)
    closeStream(out)
    out.push({
      type: 'assistant',
      message: {
        id: `codex-call-${id}`,
        content: [{ type: 'tool_use', id: `codex-tool-${id}`, name: tool.name, input: tool.input }],
      },
    })
  }

  const itemCompleted = (item: Json, out: unknown[]) => {
    const id = str(item.id)
    switch (str(item.type)) {
      case 'agentMessage':
        if (!streamed.has(id)) appendDelta(out, 'text', str(item.text))
        streamed.delete(id)
        if (task && str(item.text)) {
          task.lastText = str(item.text)
          if (str(item.phase) === 'final_answer') task.finalText = str(item.text)
        }
        return
      case 'reasoning': {
        if (!streamed.has(id)) {
          const summary = Array.isArray(item.summary) ? item.summary.map(str).join('\n\n') : ''
          appendDelta(out, 'thinking', summary)
        }
        streamed.delete(id)
        return
      }
      default: {
        if (!codexTool(item)) return
        // A tool that finished without a start notice (history) still gets its call drawn.
        if (!toolInputs.has(id)) toolStarted(item, out)
        const result = codexToolResult(item)
        out.push({
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: `codex-tool-${id}`,
                content: result.content,
                is_error: result.isError,
              },
            ],
          },
        })
      }
    }
  }

  /** A resumed thread's earlier turns, drawn like history. */
  const replay = (thread: Json, out: unknown[]) => {
    replaying = true
    try {
      replayTurns(thread, out)
    } finally {
      replaying = false
    }
  }

  const replayTurns = (thread: Json, out: unknown[]) => {
    const turns = Array.isArray(thread.turns) ? thread.turns.filter(isObject) : []
    for (const turn of turns) {
      for (const item of Array.isArray(turn.items) ? turn.items.filter(isObject) : []) {
        if (str(item.type) === 'userMessage') {
          closeStream(out)
          const text = (Array.isArray(item.content) ? item.content : [])
            .filter(isObject)
            .map((part) => str(part.text))
            .filter(Boolean)
            .join('\n')
          if (text) {
            out.push({
              type: 'user',
              athena_replay: true,
              message: { role: 'user', content: [{ type: 'text', text }] },
            })
          }
          continue
        }
        itemCompleted(item, out)
      }
      closeStream(out)
    }
  }

  const mcpEvent = () => ({
    type: 'system',
    subtype: 'init',
    mcp_servers: [...mcp].map(([name, status]) => ({ name, status })),
  })

  const turnParams = (input: Json[]): Json => {
    const settings = options.settings()
    const policy = codexPolicy(settings.permissionMode)
    return {
      threadId,
      input,
      approvalPolicy: policy.approvalPolicy,
      sandboxPolicy: policy.sandboxPolicy,
      ...(settings.model && settings.model !== 'default' ? { model: settings.model } : {}),
      ...(settings.effort ? { effort: settings.effort } : {}),
    }
  }

  /** A delegated task reads only, or edits within the workspace (unsandboxed in Bypass). */
  const taskPolicy = (mode: 'read' | 'write') => {
    if (mode === 'read') return codexPolicy('plan')
    const bypass = options.settings().permissionMode === 'bypassPermissions'
    return codexPolicy(bypass ? 'bypassPermissions' : 'default')
  }

  const threadParams = (): Json => {
    const policy = codexPolicy(options.settings().permissionMode)
    return {
      cwd: options.cwd,
      sandbox: policy.sandbox,
      approvalPolicy: policy.approvalPolicy,
      ...(options.config ? { config: options.config } : {}),
    }
  }

  const startThread = () => request('thread/start', threadParams(), 'start')

  request(
    'initialize',
    { clientInfo: { name: 'athena', title: 'Athena', version: '1' } },
    'initialize',
  )

  const onResponse = (message: Json): unknown[] => {
    const id = typeof message.id === 'number' ? message.id : -1
    const waiting = calls.get(id)
    if (waiting) {
      calls.delete(id)
      if (isObject(message.error)) {
        waiting.reject(new Error(str(message.error.message) || 'Codex error'))
      } else waiting.resolve(isObject(message.result) ? message.result : {})
      return []
    }
    const kind = pending.get(id)
    pending.delete(id)
    const error = isObject(message.error) ? str(message.error.message) || 'Codex error' : ''
    const result = isObject(message.result) ? message.result : {}
    const out: unknown[] = []
    switch (kind) {
      case 'initialize':
        if (error) {
          options.onFatal(error)
          return out
        }
        send({ method: 'initialized' })
        request('model/list', {}, 'models')
        if (options.sessionId) {
          request('thread/resume', { threadId: options.sessionId, ...threadParams() }, 'resume')
        } else startThread()
        return out
      case 'models': {
        const models = (Array.isArray(result.data) ? result.data : [])
          .filter(isObject)
          .filter((model) => model.hidden !== true)
          .map((model) => ({
            value: str(model.id),
            displayName: str(model.displayName) || str(model.id),
            description: str(model.description) || undefined,
            // Claude's `initialize` field name, which the reducer reads.
            supportedEffortLevels: (Array.isArray(model.supportedReasoningEfforts)
              ? model.supportedReasoningEfforts
              : []
            )
              .filter(isObject)
              .map((option) => str(option.reasoningEffort))
              .filter(Boolean),
          }))
          .filter((model) => model.value)
        if (models.length) {
          out.push({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: 'athena-init-codex',
              response: { models, commands: [] },
            },
          })
        }
        return out
      }
      case 'resume':
      case 'start': {
        if (error) {
          // A conversation Codex no longer has starts over instead of failing.
          if (kind === 'resume') {
            startThread()
            return out
          }
          options.onFatal(error)
          return out
        }
        const thread = isObject(result.thread) ? result.thread : {}
        threadId = str(thread.id) || options.sessionId || null
        threadModel = str(result.model)
        if (kind === 'resume') replay(thread, out)
        closeStream(out)
        out.push({ type: 'system', subtype: 'init', session_id: threadId, model: threadModel })
        for (const input of queued.splice(0)) {
          turnOpen = true
          request('turn/start', turnParams(input), 'turn')
        }
        return out
      }
      case 'taskStart': {
        if (error || !task) {
          if (task) endTask({ ok: false, text: error })
          // The chat showed the task as started; this ends it on screen too.
          out.push({
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            result: error,
          })
          return out
        }
        const thread = isObject(result.thread) ? result.thread : {}
        threadId = str(thread.id) || threadId
        threadModel = str(result.model) || threadModel
        closeStream(out)
        out.push({ type: 'system', subtype: 'init', session_id: threadId, model: threadModel })
        const policy = taskPolicy(task.mode)
        turnOpen = true
        request(
          'turn/start',
          {
            ...turnParams(task.input),
            approvalPolicy: policy.approvalPolicy,
            sandboxPolicy: policy.sandboxPolicy,
          },
          'taskTurn',
        )
        return out
      }
      case 'taskTurn':
        if (error) {
          turnOpen = false
          endTask({ ok: false, text: error })
          closeStream(out)
          out.push({
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            result: error,
          })
        }
        return out
      case 'turn':
        if (error) {
          turnOpen = false
          closeStream(out)
          out.push({
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            result: error,
          })
        }
        return out
      default:
        return out
    }
  }

  const onNotification = (method: string, params: Json): unknown[] => {
    const out: unknown[] = []
    const item = isObject(params.item) ? params.item : {}
    switch (method) {
      case 'turn/started':
        activeTurnId = isObject(params.turn) ? str(params.turn.id) || null : null
        return out
      case 'turn/completed': {
        closeStream(out)
        const turn = isObject(params.turn) ? params.turn : {}
        const status = str(turn.status)
        const turnError = isObject(turn.error) ? str(turn.error.message) : ''
        activeTurnId = null
        turnOpen = false
        const failed = status === 'failed'
        if (task) {
          endTask({
            ok: status === 'completed',
            text:
              task.finalText ||
              task.lastText ||
              turnError ||
              (status === 'interrupted' ? 'Interrupted by the person in Athena.' : status),
          })
        }
        out.push({
          type: 'result',
          subtype: failed || status === 'interrupted' ? 'error_during_execution' : 'success',
          is_error: failed,
          result: failed ? turnError || status : '',
          duration_ms: num(turn.durationMs),
        })
        return out
      }
      case 'item/agentMessage/delta':
        streamed.add(str(params.itemId))
        appendDelta(out, 'text', str(params.delta))
        return out
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        streamed.add(str(params.itemId))
        appendDelta(out, 'thinking', str(params.delta))
        return out
      case 'item/started':
        toolStarted(item, out)
        return out
      case 'item/completed':
        itemCompleted(item, out)
        return out
      case 'turn/plan/updated': {
        // A plan reads like Claude's todo list, which the chat pins above the composer.
        closeStream(out)
        planCount += 1
        const todos = (Array.isArray(params.plan) ? params.plan : [])
          .filter(isObject)
          .map((step) => {
            const status = str(step.status)
            return {
              content: str(step.step),
              activeForm: str(step.step),
              status: status === 'inProgress' ? 'in_progress' : status || 'pending',
            }
          })
        const id = `codex-plan-${threadId}-${planCount}`
        out.push(
          {
            type: 'assistant',
            message: {
              id,
              content: [{ type: 'tool_use', id, name: 'TodoWrite', input: { todos } }],
            },
          },
          {
            type: 'user',
            message: {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: id, content: '' }],
            },
          },
        )
        return out
      }
      case 'thread/tokenUsage/updated': {
        const usage = isObject(params.tokenUsage) ? params.tokenUsage : {}
        const last = isObject(usage.last) ? usage.last : {}
        out.push({
          type: 'system',
          subtype: 'context_usage',
          tokens: num(last.inputTokens),
          window: num(usage.modelContextWindow),
        })
        return out
      }
      case 'mcpServer/oauthLogin/completed':
        // The thread picks up the new sign-in when its servers reload.
        if (params.success === true) void call('config/mcpServer/reload').catch(() => undefined)
        return out
      case 'thread/compacted':
        out.push({ type: 'system', subtype: 'compact_boundary' })
        return out
      case 'mcpServer/startupStatus/updated': {
        const name = str(params.name)
        if (!name) return out
        mcp.set(name, MCP_STATUS[str(params.status)] ?? str(params.status))
        out.push(mcpEvent())
        return out
      }
      case 'error': {
        // A retried error is only a hiccup; one inside a turn comes back with its result.
        if (params.willRetry === true || activeTurnId) return out
        const error = isObject(params.error) ? str(params.error.message) : ''
        if (error) out.push({ type: 'control_response', response: { subtype: 'error', error } })
        return out
      }
      default:
        return out
    }
  }

  const onRequest = (message: Json): unknown[] => {
    const method = str(message.method)
    const params = isObject(message.params) ? message.params : {}
    const itemId = str(params.itemId)
    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval'
    ) {
      const requestId = `${PERMISSION_PREFIX}${String(message.id)}`
      approvals.set(requestId, message.id)
      const known = toolInputs.get(itemId)
      const tool =
        method === 'item/commandExecution/requestApproval'
          ? {
              name: 'Bash',
              input: {
                command: codexCommand(str(params.command)) || str(known?.input.command),
                description: str(params.reason) || undefined,
              },
            }
          : (known ?? { name: 'Edit', input: { file_path: str(params.grantRoot) } })
      return [
        {
          type: 'control_request',
          request_id: requestId,
          request: {
            subtype: 'can_use_tool',
            tool_name: tool.name,
            input: tool.input,
            tool_use_id: `codex-tool-${itemId}`,
          },
        },
      ]
    }
    // Questions and grants Athena cannot draw yet are declined, so the turn goes on.
    send({
      id: message.id,
      error: { code: -32601, message: `${method} is not supported by this client` },
    })
    return []
  }

  return {
    liveSettings: true,

    receive: (raw) => {
      if (!isObject(raw)) return []
      if ('method' in raw && 'id' in raw) return onRequest(raw)
      if ('method' in raw) {
        return onNotification(str(raw.method), isObject(raw.params) ? raw.params : {})
      }
      return onResponse(raw)
    },

    prompt: (content) => {
      const input = codexInput(content)
      if (!input.length) return
      if (threadId) {
        turnOpen = true
        request('turn/start', turnParams(input), 'turn')
      } else queued.push(input)
    },

    cancel: () => {
      if (threadId && activeTurnId) {
        request('turn/interrupt', { threadId, turnId: activeTurnId }, 'interrupt')
      }
    },

    isIdle: () => !turnOpen && !activeTurnId && !task && queued.length === 0,

    runTask: (content, mode) => {
      const input = codexInput(content)
      if (task || !threadId || !input.length) {
        return Promise.resolve({ ok: false, text: 'The Codex chat is busy.' })
      }
      return new Promise<CousinTaskOutcome>((resolve) => {
        task = { input, mode, finalText: '', lastText: '', resolve }
        // A thread of its own: the task carries none of the chat's earlier history.
        const policy = taskPolicy(mode)
        request(
          'thread/start',
          { ...threadParams(), sandbox: policy.sandbox, approvalPolicy: policy.approvalPolicy },
          'taskStart',
        )
      })
    },

    abortTask: (reason) => endTask({ ok: false, text: reason }),

    close: (reason) => {
      endTask({ ok: false, text: reason })
      for (const waiting of calls.values()) waiting.reject(new Error(reason))
      calls.clear()
    },

    mcp: {
      list: async () =>
        parseCodexMcpStatus(
          await call('mcpServerStatus/list', {
            detail: 'toolsAndAuthOnly',
            limit: 100,
            ...(threadId ? { threadId } : {}),
          }),
          Object.keys(options.config ?? {}).map((key) => key.replace(/^mcp_servers\./, '')),
        ),
      reconnect: async () => {
        await call('config/mcpServer/reload')
      },
      authenticate: async (name) => {
        const reply = await call('mcpServer/oauth/login', {
          name,
          ...(threadId ? { threadId } : {}),
        })
        return { authUrl: str(reply.authorizationUrl) || null, selfCompletes: true }
      },
    },

    compact: () => {
      if (threadId) request('thread/compact/start', { threadId }, 'other')
    },

    ownsPermission: (requestId) => approvals.has(requestId),

    // The model travels with the next turn.
    setModel: () => undefined,

    answerPermission: (requestId, decision: PermissionDecision) => {
      if (!approvals.has(requestId)) return
      const rpcId = approvals.get(requestId)
      approvals.delete(requestId)
      send({
        id: rpcId,
        result: {
          decision:
            decision.behavior === 'deny'
              ? 'decline'
              : decision.updatedPermissions?.length
                ? 'acceptForSession'
                : 'accept',
        },
      })
    },
  }
}
