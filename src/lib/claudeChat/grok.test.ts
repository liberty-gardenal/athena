import { describe, expect, it } from 'vitest'

import { grokToolOutput, translateGrokEvent } from './grok'
import { createChatState, reduceChatEvent } from './protocol'

const bytes = (text: string) => Array.from(new TextEncoder().encode(text))

describe('Grok translator', () => {
  it('draws a recorded Grok turn as a Bash call with its decoded output', () => {
    const events = [
      { type: 'system', subtype: 'init', session_id: '71449c59-2a9f-447f-8c41-e2f848b9824e' },
      {
        type: 'assistant',
        message: {
          id: 'msg_0',
          content: [
            {
              type: 'tool_use',
              id: 'call-1',
              name: 'run_terminal_command',
              input: { command: 'ls' },
            },
          ],
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call-1',
              content: JSON.stringify({
                type: 'Bash',
                output: bytes('a.txt\nb.txt\n'),
                exit_code: 0,
              }),
            },
          ],
        },
      },
      { type: 'result', subtype: 'success', is_error: false, duration_ms: 5152, result: 'ok' },
    ]
    let state = { ...createChatState(), busy: true }
    for (const raw of events)
      for (const event of translateGrokEvent(raw)) state = reduceChatEvent(state, event)

    const call = state.items.find((item) => item.kind === 'assistant')
    expect(call?.kind === 'assistant' && call.blocks[0]).toMatchObject({ name: 'Bash' })
    expect(state.toolResults['call-1']).toEqual({ content: 'a.txt\nb.txt\n', isError: false })
    expect(state.busy).toBe(false)
  })

  it('prefers the prompt-ready output and leaves plain text alone', () => {
    expect(grokToolOutput(JSON.stringify({ output_for_prompt: 'short', output: [1] }))).toBe(
      'short',
    )
    expect(grokToolOutput('plain text')).toBe('plain text')
    expect(grokToolOutput('{not json')).toBe('{not json')
  })
})
