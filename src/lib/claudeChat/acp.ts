/**
 * A client for the Agent Client Protocol (https://agentclientprotocol.com): JSON-RPC 2.0 over the
 * agent's stdio, used by Hermes (`hermes acp`) and Kimi Code (`kimi acp`). It drives the session
 * (initialize → session/new or session/load → session/prompt) and turns the agent's updates into
 * the Claude Code events the chat reducer draws, including real permission prompts.
 */

import type { AcpMcpServer } from '../secondBrain'
import type { PermissionDecision } from './protocol'

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const str = (value: unknown): string => (typeof value === 'string' ? value : '')

export const ACP_PROTOCOL_VERSION = 1
/** Permission prompts reach the chat under this prefix, so answers find their way back. */
const PERMISSION_PREFIX = 'acp:'

export type AcpDriver = {
  /** One line from the agent in, the chat events it means out. */
  receive: (raw: unknown) => unknown[]
  /** Sends a prompt (Claude-shaped content blocks); queued until the session exists. */
  prompt: (content: unknown[]) => void
  cancel: () => void
  /** True when the permission request came from this driver. */
  ownsPermission: (requestId: string) => boolean
  /** Switches the session's model (Hermes: provider and model, "motor"). */
  setModel: (modelId: string) => void
  answerPermission: (requestId: string, decision: PermissionDecision) => void
}

type Pending = 'initialize' | 'load' | 'new' | 'prompt' | 'model' | 'other'

type AcpModel = { value: string; displayName: string; description?: string }
type AcpCommand = { name: string; description: string; argumentHint?: string }

type PermissionOption = { optionId: string; kind: string }

/** ACP tool kinds under the names the chat already summarises. */
export function acpTool(update: Json): { name: string; input: Json } {
  const raw = isObject(update.rawInput) ? update.rawInput : {}
  const title = str(update.title)
  const path = Array.isArray(update.locations)
    ? str((update.locations.find(isObject) as Json | undefined)?.path)
    : ''
  switch (str(update.kind)) {
    case 'execute': {
      const command = str(raw.command) || str(raw.cmd) || title
      return { name: 'Bash', input: { command, description: str(raw.description) || undefined } }
    }
    case 'read':
      return { name: 'Read', input: { file_path: path || str(raw.path) || title } }
    case 'edit':
      return { name: 'Edit', input: { file_path: path || str(raw.path) || title, ...raw } }
    case 'search':
      return { name: 'Grep', input: { pattern: str(raw.pattern) || str(raw.query) || title } }
    case 'fetch':
      return { name: 'WebFetch', input: { url: str(raw.url) || title } }
    default:
      return { name: title || str(update.kind) || 'tool', input: raw }
  }
}

/** The text of a tool call's content list (text blocks, diffs as their new text). */
function toolCallText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((entry) => {
      if (!isObject(entry)) return ''
      if (entry.type === 'content' && isObject(entry.content)) return str(entry.content.text)
      if (entry.type === 'diff') return `${str(entry.path)}\n${str(entry.newText)}`
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

/** Image blocks of a tool call's content list, in the MCP shape `toolResultImages` reads. */
function toolCallImages(content: unknown): Json[] {
  if (!Array.isArray(content)) return []
  return content.flatMap((entry) =>
    isObject(entry) &&
    entry.type === 'content' &&
    isObject(entry.content) &&
    entry.content.type === 'image' &&
    str(entry.content.data)
      ? [{ type: 'image', data: str(entry.content.data), mimeType: str(entry.content.mimeType) }]
      : [],
  )
}

/** Claude content blocks as ACP prompt blocks. */
export function acpPromptBlocks(content: unknown[]): Json[] {
  return content.filter(isObject).flatMap((block): Json[] => {
    if (block.type === 'text') return [{ type: 'text', text: str(block.text) }]
    if (block.type === 'image' && isObject(block.source)) {
      return [
        { type: 'image', mimeType: str(block.source.media_type), data: str(block.source.data) },
      ]
    }
    return []
  })
}

export function createAcpDriver(options: {
  cwd: string
  sessionId?: string
  /** Model to switch to once the session exists (the one picked last time). */
  model?: string
  write: (message: Json) => void
  /** The session could not be opened (not signed in, wrong host): the chat shows this. */
  onFatal: (error: string) => void
  /** Stdio MCP servers the agent starts for the session (the Second Brain). */
  mcpServers?: AcpMcpServer[]
}): AcpDriver {
  const mcpServers = options.mcpServers ?? []
  let nextId = 1
  const pending = new Map<number, Pending>()
  const permissions = new Map<string, { rpcId: unknown; options: PermissionOption[] }>()
  let sessionId: string | null = null
  let canLoad = false
  const queued: Json[][] = []
  let models: AcpModel[] = []
  let commands: AcpCommand[] = []
  let pendingModel: string | null = null

  // Streaming state: one assistant message per stretch of text/thinking between tool calls.
  let messageCount = 0
  let streamOpen = false
  let blockIndex = -1
  let blockType: 'text' | 'thinking' | null = null
  let planCount = 0
  /** User text replayed by session/load, flushed as one message at the next other update. */
  let replayedUser = ''

  const request = (method: string, params: Json, kind: Pending) => {
    const id = nextId++
    pending.set(id, kind)
    options.write({ jsonrpc: '2.0', id, method, params })
  }

  const sendPrompt = (blocks: Json[]) =>
    request('session/prompt', { sessionId, prompt: blocks }, 'prompt')

  request(
    'initialize',
    {
      protocolVersion: ACP_PROTOCOL_VERSION,
      // The agent keeps its own file and terminal tools; Athena only shows what they do.
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'athena', version: '1' },
    },
    'initialize',
  )

  /** Models and slash commands reach the composer the way Claude's `initialize` reply does. */
  const catalog = () => ({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'athena-init-acp',
      response: { models, commands },
    },
  })

  const closeStream = (out: unknown[]) => {
    if (!streamOpen) return
    out.push({ type: 'stream_event', event: { type: 'message_stop' } })
    streamOpen = false
    blockIndex = -1
    blockType = null
  }

  const flushReplay = (out: unknown[]) => {
    if (!replayedUser) return
    out.push({
      type: 'user',
      athena_replay: true,
      message: { role: 'user', content: [{ type: 'text', text: replayedUser }] },
    })
    replayedUser = ''
  }

  const appendDelta = (out: unknown[], type: 'text' | 'thinking', text: string) => {
    if (!text) return
    if (!streamOpen) {
      messageCount += 1
      streamOpen = true
      out.push({
        type: 'stream_event',
        // A session/load replays the conversation: drawn like history, not a turn.
        ...(pending.size && [...pending.values()].includes('load') ? { athena_replay: true } : {}),
        event: { type: 'message_start', message: { id: `acp-msg-${sessionId}-${messageCount}` } },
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

  const toolResult = (update: Json, out: unknown[]) => {
    const status = str(update.status)
    if (status !== 'completed' && status !== 'failed') return
    const text =
      toolCallText(update.content) || (typeof update.rawOutput === 'string' ? update.rawOutput : '')
    const images = toolCallImages(update.content)
    out.push({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: `acp-tool-${str(update.toolCallId)}`,
            content: images.length ? [{ type: 'text', text }, ...images] : text,
            is_error: status === 'failed',
          },
        ],
      },
    })
  }

  const onUpdate = (update: Json): unknown[] => {
    const out: unknown[] = []
    const kind = str(update.sessionUpdate)
    if (kind === 'user_message_chunk') {
      closeStream(out)
      if (isObject(update.content)) replayedUser += str(update.content.text)
      return out
    }
    flushReplay(out)
    switch (kind) {
      case 'agent_message_chunk':
        if (isObject(update.content)) appendDelta(out, 'text', str(update.content.text))
        break
      case 'agent_thought_chunk':
        if (isObject(update.content)) appendDelta(out, 'thinking', str(update.content.text))
        break
      case 'tool_call': {
        closeStream(out)
        const tool = acpTool(update)
        out.push({
          type: 'assistant',
          message: {
            id: `acp-call-${str(update.toolCallId)}`,
            content: [
              {
                type: 'tool_use',
                id: `acp-tool-${str(update.toolCallId)}`,
                name: tool.name,
                input: tool.input,
              },
            ],
          },
        })
        toolResult(update, out)
        break
      }
      case 'tool_call_update':
        toolResult(update, out)
        break
      case 'available_commands_update':
        commands = (Array.isArray(update.availableCommands) ? update.availableCommands : [])
          .filter(isObject)
          .map((command) => ({
            name: str(command.name),
            description: str(command.description),
            argumentHint: isObject(command.input)
              ? str(command.input.hint) || undefined
              : undefined,
          }))
          .filter((command) => command.name)
        out.push(catalog())
        break
      case 'plan': {
        // A plan reads like Claude's todo list, which the chat pins above the composer.
        closeStream(out)
        planCount += 1
        const todos = (Array.isArray(update.entries) ? update.entries : [])
          .filter(isObject)
          .map((entry) => ({
            content: str(entry.content),
            activeForm: str(entry.content),
            status: str(entry.status) || 'pending',
          }))
        const id = `acp-plan-${sessionId}-${planCount}`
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
        break
      }
      default:
        break
    }
    return out
  }

  const onResponse = (message: Json): unknown[] => {
    const id = typeof message.id === 'number' ? message.id : -1
    const kind = pending.get(id)
    pending.delete(id)
    const error = isObject(message.error) ? str(message.error.message) || 'ACP error' : ''
    const result = isObject(message.result) ? message.result : {}
    const out: unknown[] = []

    switch (kind) {
      case 'initialize': {
        if (error) {
          options.onFatal(error)
          return out
        }
        const capabilities = isObject(result.agentCapabilities) ? result.agentCapabilities : {}
        canLoad = capabilities.loadSession === true
        if (options.sessionId && canLoad) {
          request(
            'session/load',
            { sessionId: options.sessionId, cwd: options.cwd, mcpServers },
            'load',
          )
        } else {
          request('session/new', { cwd: options.cwd, mcpServers }, 'new')
        }
        return out
      }
      case 'load':
      case 'new': {
        if (error) {
          // A conversation the agent no longer has starts over instead of failing.
          if (kind === 'load') {
            request('session/new', { cwd: options.cwd, mcpServers }, 'new')
            return out
          }
          options.onFatal(error)
          return out
        }
        sessionId = str(result.sessionId) || options.sessionId || null
        flushReplay(out)
        closeStream(out)
        const modelState = isObject(result.models) ? result.models : {}
        models = (Array.isArray(modelState.availableModels) ? modelState.availableModels : [])
          .filter(isObject)
          .map((model) => ({
            value: str(model.modelId),
            displayName: str(model.name) || str(model.modelId),
            description: str(model.description) || undefined,
          }))
          .filter((model) => model.value)
        const current = str(modelState.currentModelId)
        out.push({
          type: 'system',
          subtype: 'init',
          session_id: sessionId,
          model: current || undefined,
        })
        if (models.length || commands.length) out.push(catalog())
        // The model picked last time; else, when Hermes sits on its unresolved `auto:` placeholder
        // (no provider behind it, so every turn fails), the first real model it offers.
        const wanted =
          options.model && models.some((m) => m.value === options.model)
            ? options.model
            : current.startsWith('auto:')
              ? models.find((m) => !m.value.startsWith('auto:'))?.value
              : undefined
        if (wanted && wanted !== current) {
          pendingModel = wanted
          request('session/set_model', { sessionId, modelId: wanted }, 'model')
        }
        for (const blocks of queued.splice(0)) sendPrompt(blocks)
        return out
      }
      case 'model': {
        const chosen = pendingModel
        pendingModel = null
        if (error) {
          out.push({ type: 'control_response', response: { subtype: 'error', error } })
        } else if (chosen) {
          out.push({ type: 'system', subtype: 'init', session_id: sessionId, model: chosen })
        }
        return out
      }
      case 'prompt': {
        flushReplay(out)
        closeStream(out)
        const stopReason = str(result.stopReason)
        const failed = Boolean(error) || (stopReason !== '' && stopReason !== 'end_turn')
        out.push({
          type: 'result',
          subtype: failed ? 'error_during_execution' : 'success',
          is_error: failed && stopReason !== 'cancelled',
          result: error || (failed && stopReason !== 'cancelled' ? stopReason : ''),
        })
        return out
      }
      default:
        return out
    }
  }

  const onRequest = (message: Json): unknown[] => {
    const method = str(message.method)
    const params = isObject(message.params) ? message.params : {}
    if (method === 'session/request_permission') {
      const call = isObject(params.toolCall) ? params.toolCall : {}
      const requestId = `${PERMISSION_PREFIX}${String(message.id)}`
      permissions.set(requestId, {
        rpcId: message.id,
        options: (Array.isArray(params.options) ? params.options : [])
          .filter(isObject)
          .map((option) => ({ optionId: str(option.optionId), kind: str(option.kind) })),
      })
      const tool = acpTool(call)
      return [
        {
          type: 'control_request',
          request_id: requestId,
          request: {
            subtype: 'can_use_tool',
            tool_name: tool.name,
            display_name: str(call.title) || undefined,
            input: tool.input,
            tool_use_id: `acp-tool-${str(call.toolCallId)}`,
          },
        },
      ]
    }
    // Athena advertised no file or terminal access, so anything else is not ours to serve.
    options.write({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: `${method} is not supported by this client` },
    })
    return []
  }

  return {
    receive: (raw) => {
      if (!isObject(raw) || raw.jsonrpc !== '2.0') return []
      if ('method' in raw && 'id' in raw) return onRequest(raw)
      if ('method' in raw) {
        const params = isObject(raw.params) ? raw.params : {}
        return raw.method === 'session/update' && isObject(params.update)
          ? onUpdate(params.update)
          : []
      }
      return onResponse(raw)
    },

    prompt: (content) => {
      const blocks = acpPromptBlocks(content)
      if (!blocks.length) return
      if (sessionId) sendPrompt(blocks)
      else queued.push(blocks)
    },

    cancel: () => {
      if (sessionId)
        options.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
    },

    ownsPermission: (requestId) => permissions.has(requestId),

    setModel: (modelId) => {
      if (!sessionId || !modelId) return
      pendingModel = modelId
      request('session/set_model', { sessionId, modelId }, 'model')
    },

    answerPermission: (requestId, decision) => {
      const entry = permissions.get(requestId)
      if (!entry) return
      permissions.delete(requestId)
      const pick = (...kinds: string[]) =>
        kinds.map((kind) => entry.options.find((option) => option.kind === kind)).find(Boolean)
      const option =
        decision.behavior === 'deny'
          ? pick('reject_once', 'reject_always')
          : decision.updatedPermissions?.length
            ? pick('allow_always', 'allow_once')
            : pick('allow_once', 'allow_always')
      options.write({
        jsonrpc: '2.0',
        id: entry.rpcId,
        result: {
          outcome: option
            ? { outcome: 'selected', optionId: option.optionId }
            : { outcome: 'cancelled' },
        },
      })
    },
  }
}
