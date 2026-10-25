import { describe, expect, it } from 'vitest'

import { createAntigravityTranslator } from './antigravity'
import { createChatState, reduceChatEvent } from './protocol'

const CONV = '90addcaf-f2ba-4173-a35d-ef36618c1225'

/** A turn recorded from `agy --output-format=stream-json`. */
const TURN = [
  { event: 'init', conversation_id: CONV, init: { cwd: '/code', tools: ['run_command'] } },
  {
    event: 'step_update',
    step_update: { conversation_id: CONV, step_index: 0, state: 'DONE', step_type: 'user_input' },
  },
  {
    event: 'step_update',
    step_update: {
      conversation_id: CONV,
      step_index: 1,
      state: 'ACTIVE',
      step_type: 'agent_response',
      text_delta: 'Vou ',
    },
  },
  {
    event: 'step_update',
    step_update: {
      conversation_id: CONV,
      step_index: 1,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: 'listar.',
    },
  },
  {
    event: 'step_update',
    step_update: {
      conversation_id: CONV,
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: { name: 'run_command', parameters: { CommandLine: 'ls -la' } },
    },
  },
  {
    event: 'step_update',
    step_update: {
      conversation_id: CONV,
      step_index: 2,
      state: 'ERROR',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: {
        name: 'run_command',
        parameters: { CommandLine: 'ls -la' },
        error: { type: 'TOOL_ERROR', message: 'user denied permission' },
      },
    },
  },
  {
    event: 'result',
    result: {
      conversation_id: CONV,
      status: 'SUCCESS',
      response: 'Vou listar.',
      duration_seconds: 4.2,
    },
  },
]

function play(events: unknown[]) {
  const translate = createAntigravityTranslator()
  let state = { ...createChatState(), busy: true }
  for (const raw of events)
    for (const event of translate(raw)) state = reduceChatEvent(state, event)
  return state
}

describe('Antigravity translator', () => {
  it('draws a turn as streamed text, a Bash call and a finished result', () => {
    const state = play(TURN)
    expect(state.sessionId).toBe(CONV)
    expect(state.busy).toBe(false)
    const assistants = state.items.filter((item) => item.kind === 'assistant')
    expect(assistants).toHaveLength(2)
    const [text, tool] = assistants
    expect(text.kind === 'assistant' && text.blocks[0]).toEqual({
      type: 'text',
      text: 'Vou listar.',
    })
    const call = tool.kind === 'assistant' ? tool.blocks[0] : null
    expect(call).toMatchObject({ type: 'tool_use', name: 'Bash', input: { command: 'ls -la' } })
    expect(state.toolResults[call && call.type === 'tool_use' ? call.id : '']).toEqual({
      content: 'user denied permission',
      isError: true,
    })
    expect(state.items.at(-1)).toMatchObject({ kind: 'result', isError: false, durationMs: 4200 })
  })

  it('reports a failed turn', () => {
    const state = play([
      { event: 'result', result: { status: 'ERROR', error: 'interrupted', duration_seconds: 0 } },
    ])
    expect(state.items.at(-1)).toMatchObject({ kind: 'result', isError: true, text: 'interrupted' })
  })
})
