/**
 * Antigravity (`agy`) speaks its own stream-json: `{"event":"init"}`, `{"event":"step_update"}`
 * per agent step and `{"event":"result"}` per turn. These helpers turn it into the Claude Code
 * events the chat reducer already understands, so the same view draws both.
 */

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const num = (value: unknown): number => (typeof value === 'number' ? value : 0)

function firstString(params: Json, keys: string[]): string {
  for (const key of keys) {
    const value = str(params[key])
    if (value) return value
  }
  return ''
}

/** Antigravity's tools under the names the chat already summarises, where one matches. */
export function antigravityTool(name: string, params: Json): { name: string; input: Json } {
  const path = firstString(params, ['AbsolutePath', 'TargetFile', 'FilePath', 'Path', 'File'])
  switch (name) {
    case 'run_command':
      return { name: 'Bash', input: { command: firstString(params, ['CommandLine', 'Command']) } }
    case 'view_file':
    case 'read_file':
      return { name: 'Read', input: { file_path: path } }
    case 'write_to_file':
      return {
        name: 'Write',
        input: { file_path: path, content: firstString(params, ['CodeContent', 'Content']) },
      }
    case 'list_dir':
      return { name: 'LS', input: { path: firstString(params, ['DirectoryPath', 'Path']) } }
    case 'grep_search':
      return {
        name: 'Grep',
        input: {
          pattern: firstString(params, ['Query', 'Pattern']),
          path: firstString(params, ['SearchPath', 'Path']),
        },
      }
    case 'search_web':
      return { name: 'WebSearch', input: { query: firstString(params, ['query', 'Query']) } }
    case 'read_url_content':
      return { name: 'WebFetch', input: { url: firstString(params, ['Url', 'url']) } }
    default:
      return { name, input: params }
  }
}

/** A user message for `agy --input-format=stream-json`: Claude's shape under `event`. */
export function antigravityUserMessage(claudeMessage: Json): Json {
  return { event: 'user', message: claudeMessage.message }
}

/** Stateful per process: it remembers which steps already opened a message or a tool call. */
export function createAntigravityTranslator(): (raw: unknown) => unknown[] {
  const opened = new Set<string>()
  const tools = new Set<string>()
  let conversation = ''

  return (raw) => {
    if (!isObject(raw)) return []
    if (raw.event === 'init') {
      const init = isObject(raw.init) ? raw.init : {}
      conversation = str(raw.conversation_id) || conversation
      return [
        {
          type: 'system',
          subtype: 'init',
          session_id: conversation,
          model: str(init.model) || undefined,
        },
      ]
    }

    if (raw.event === 'step_update' && isObject(raw.step_update)) {
      const step = raw.step_update
      const key = `${str(step.conversation_id) || conversation}:${num(step.step_index)}`
      const messageId = `agy-${key}`
      const state = str(step.state)
      const finished = state === 'DONE' || state === 'ERROR'

      if (step.step_type === 'agent_response') {
        const out: unknown[] = []
        const text = str(step.text_delta)
        if (text && !opened.has(key)) {
          opened.add(key)
          out.push(
            { type: 'stream_event', event: { type: 'message_start', message: { id: messageId } } },
            {
              type: 'stream_event',
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' },
              },
            },
          )
        }
        if (text) {
          out.push({
            type: 'stream_event',
            event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
          })
        }
        if (finished && opened.has(key)) {
          out.push({ type: 'stream_event', event: { type: 'message_stop' } })
        }
        return out
      }

      if (step.step_type === 'tool') {
        const info = isObject(step.tool_info) ? step.tool_info : {}
        const toolUseId = `agy-tool-${key}`
        const out: unknown[] = []
        if (!tools.has(key)) {
          tools.add(key)
          const tool = antigravityTool(
            str(step.tool_name) || str(info.name),
            isObject(info.parameters) ? info.parameters : {},
          )
          out.push({
            type: 'assistant',
            message: {
              id: messageId,
              content: [{ type: 'tool_use', id: toolUseId, name: tool.name, input: tool.input }],
            },
          })
        }
        if (finished) {
          const error = isObject(info.error) ? str(info.error.message) : ''
          out.push({
            type: 'user',
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseId,
                  content: error || str(info.output),
                  is_error: state === 'ERROR',
                },
              ],
            },
          })
        }
        return out
      }
      return []
    }

    if (raw.event === 'result' && isObject(raw.result)) {
      const result = raw.result
      const failed = str(result.status) !== 'SUCCESS'
      return [
        {
          type: 'result',
          subtype: failed ? 'error_during_execution' : 'success',
          is_error: failed,
          result: str(result.error),
          duration_ms: num(result.duration_seconds) * 1000,
        },
      ]
    }
    return []
  }
}
