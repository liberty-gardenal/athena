/**
 * Grok's `--output-format streaming-messages-json` is Claude Code's stream-json in all but names:
 * its tools are called `run_terminal_command`, `read_file`… and a tool result is a JSON envelope
 * whose output is a byte array. This renames and decodes, and passes everything else through.
 */

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const str = (value: unknown): string => (typeof value === 'string' ? value : '')

const TOOL_NAMES: Record<string, string> = {
  run_terminal_command: 'Bash',
  read_file: 'Read',
  search_replace: 'Edit',
  list_dir: 'LS',
  grep: 'Grep',
  todo_write: 'TodoWrite',
  web_search: 'WebSearch',
  web_fetch: 'WebFetch',
  ask_user_question: 'AskUserQuestion',
}

function renameBlock(block: unknown): unknown {
  if (!isObject(block) || block.type !== 'tool_use') return block
  const name = TOOL_NAMES[str(block.name)]
  return name ? { ...block, name } : block
}

/** The readable text of Grok's tool result envelope, or the content unchanged. */
export function grokToolOutput(content: unknown): unknown {
  if (typeof content !== 'string' || !content.startsWith('{')) return content
  try {
    const envelope = JSON.parse(content) as Json
    if (typeof envelope.output_for_prompt === 'string') return envelope.output_for_prompt
    if (Array.isArray(envelope.output)) {
      const bytes = Uint8Array.from(
        envelope.output.filter((n): n is number => typeof n === 'number'),
      )
      return new TextDecoder().decode(bytes)
    }
    if (typeof envelope.output === 'string') return envelope.output
    return content
  } catch {
    return content
  }
}

export function translateGrokEvent(raw: unknown): unknown[] {
  if (!isObject(raw)) return []
  if (raw.type === 'assistant' && isObject(raw.message) && Array.isArray(raw.message.content)) {
    return [{ ...raw, message: { ...raw.message, content: raw.message.content.map(renameBlock) } }]
  }
  if (
    raw.type === 'stream_event' &&
    isObject(raw.event) &&
    raw.event.type === 'content_block_start'
  ) {
    return [
      { ...raw, event: { ...raw.event, content_block: renameBlock(raw.event.content_block) } },
    ]
  }
  if (raw.type === 'user' && isObject(raw.message) && Array.isArray(raw.message.content)) {
    const content = raw.message.content.map((block) =>
      isObject(block) && block.type === 'tool_result'
        ? { ...block, content: grokToolOutput(block.content) }
        : block,
    )
    return [{ ...raw, message: { ...raw.message, content } }]
  }
  return [raw]
}
