import { describe, expect, it } from 'vitest'

import {
  addLocalUserMessage,
  type ChatAssistantItem,
  type ChatState,
  contextUsage,
  createChatState,
  historyToState,
  latestTodos,
  modelFromArgs,
  permissionModeFromArgs,
  permissionResponse,
  reduceChatEvent,
  userMessage,
} from './protocol'

const SESSION = 'b02ee5a8-f66c-43c9-9a6a-5507d4a78ba6'

function run(events: unknown[], state: ChatState = createChatState()): ChatState {
  return events.reduce<ChatState>((current, event) => reduceChatEvent(current, event), state)
}

function stream(event: Record<string, unknown>, parent: string | null = null) {
  return { type: 'stream_event', event, session_id: SESSION, parent_tool_use_id: parent }
}

/** The shape Claude Code 2.1 emits for one turn: thinking, then a Write call, then the answer. */
const toolTurn = [
  {
    type: 'system',
    subtype: 'init',
    session_id: SESSION,
    model: 'claude-haiku-4-5',
    permissionMode: 'default',
  },
  stream({
    type: 'message_start',
    message: {
      id: 'msg_1',
      usage: { input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 90 },
    },
  }),
  stream({
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'thinking', thinking: '' },
  }),
  stream({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'thinking_delta', thinking: 'The user ' },
  }),
  stream({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'thinking_delta', thinking: 'wants a file.' },
  }),
  {
    type: 'assistant',
    message: {
      id: 'msg_1',
      model: 'claude-haiku-4-5',
      content: [{ type: 'thinking', thinking: 'The user wants a file.' }],
    },
    parent_tool_use_id: null,
  },
  stream({
    type: 'content_block_start',
    index: 1,
    content_block: { type: 'tool_use', id: 'toolu_1', name: 'Write', input: {} },
  }),
  stream({
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'input_json_delta', partial_json: '{"file_path":' },
  }),
  {
    type: 'assistant',
    message: {
      id: 'msg_1',
      content: [
        {
          type: 'tool_use',
          id: 'toolu_1',
          name: 'Write',
          input: { file_path: '/w/hello.txt', content: 'hi' },
        },
      ],
    },
    parent_tool_use_id: null,
  },
  stream({ type: 'message_stop' }),
  {
    type: 'control_request',
    request_id: 'req-1',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'Write',
      display_name: 'Write',
      input: { file_path: '/w/hello.txt', content: 'hi' },
      description: 'hello.txt',
      permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
      tool_use_id: 'toolu_1',
    },
  },
]

const toolResult = {
  type: 'user',
  message: {
    role: 'user',
    content: [
      { tool_use_id: 'toolu_1', type: 'tool_result', content: 'File created successfully' },
    ],
  },
  parent_tool_use_id: null,
}

const answer = [
  stream({ type: 'message_start', message: { id: 'msg_2' } }),
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'do' } }),
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ne' } }),
]

describe('reduceChatEvent', () => {
  it('builds one assistant message from streamed and final blocks', () => {
    const state = run(toolTurn)
    expect(state.sessionId).toBe(SESSION)
    expect(state.activeModel).toBe('claude-haiku-4-5')
    expect(state.contextTokens).toBe(1000)

    const assistant = state.items.filter((item) => item.kind === 'assistant')
    expect(assistant).toHaveLength(1)
    const blocks = (assistant[0] as ChatAssistantItem).blocks
    expect(blocks).toEqual([
      { type: 'thinking', text: 'The user wants a file.' },
      {
        type: 'tool_use',
        id: 'toolu_1',
        name: 'Write',
        input: { file_path: '/w/hello.txt', content: 'hi' },
      },
    ])
    expect((assistant[0] as ChatAssistantItem).streaming).toBe(false)
  })

  it('queues permission prompts and links tool results to their call', () => {
    const state = run([...toolTurn, toolResult])
    expect(state.pending).toHaveLength(1)
    expect(state.pending[0]).toMatchObject({
      requestId: 'req-1',
      toolName: 'Write',
      toolUseId: 'toolu_1',
      suggestions: [{ type: 'setMode', mode: 'acceptEdits' }],
    })
    expect(state.toolResults.toolu_1).toEqual({
      content: 'File created successfully',
      isError: false,
    })
  })

  it('drops a prompt the CLI cancels', () => {
    const state = run([...toolTurn, { type: 'control_cancel_request', request_id: 'req-1' }])
    expect(state.pending).toEqual([])
  })

  it('streams text deltas before the final block arrives', () => {
    const state = run([...toolTurn, toolResult, ...answer])
    const last = state.items[state.items.length - 1] as ChatAssistantItem
    expect(last.id).toBe('msg_2')
    expect(last.streaming).toBe(true)
    expect(last.blocks).toEqual([{ type: 'text', text: 'done' }])
    expect(state.streamingId).toBe('msg_2')
  })

  it('ends the turn on result, closing open prompts', () => {
    const busy = addLocalUserMessage(createChatState(), 'make a file', [])
    const state = run(
      [
        ...toolTurn,
        toolResult,
        ...answer,
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          duration_ms: 4792,
          total_cost_usd: 0.02,
        },
      ],
      busy,
    )
    expect(state.busy).toBe(false)
    expect(state.pending).toEqual([])
    expect(state.streamingId).toBeNull()
    expect(state.items.every((item) => item.kind !== 'assistant' || !item.streaming)).toBe(true)
    expect(state.items[state.items.length - 1]).toMatchObject({
      kind: 'result',
      isError: false,
      durationMs: 4792,
    })
  })

  it('keeps block positions when a block kind is not drawn', () => {
    const state = run([
      stream({ type: 'message_start', message: { id: 'm' } }),
      stream({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'redacted_thinking', data: 'x' },
      }),
      {
        type: 'assistant',
        message: { id: 'm', content: [{ type: 'redacted_thinking', data: 'x' }] },
      },
      stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
      stream({
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: 'hello' },
      }),
      { type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'hello' }] } },
    ])
    const blocks = (state.items[0] as ChatAssistantItem).blocks
    expect(blocks.filter((block) => block.type === 'text' && block.text === 'hello')).toHaveLength(
      1,
    )
  })

  it('keeps subagent messages apart from the main thread', () => {
    const state = run([
      stream({ type: 'message_start', message: { id: 'main' } }),
      stream({ type: 'message_start', message: { id: 'sub' } }, 'toolu_task'),
      stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      stream({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'main text' },
      }),
      {
        type: 'assistant',
        message: { id: 'sub', content: [{ type: 'tool_use', id: 't2', name: 'Read', input: {} }] },
        parent_tool_use_id: 'toolu_task',
      },
    ])
    const main = state.items.find((item) => item.id === 'main') as ChatAssistantItem
    const sub = state.items.find((item) => item.id === 'sub') as ChatAssistantItem
    expect(main.blocks).toEqual([{ type: 'text', text: 'main text' }])
    expect(sub.parentToolUseId).toBe('toolu_task')
  })

  it('reads models, commands and the account from the initialize reply', () => {
    const state = reduceChatEvent(createChatState({ status: 'starting' }), {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'athena-init-3',
        response: {
          commands: [
            {
              name: 'compact',
              description: 'Compact the conversation',
              argumentHint: '<instructions>',
            },
          ],
          models: [
            {
              value: 'opus',
              displayName: 'Opus',
              description: 'Most capable',
              supportsAutoMode: true,
            },
          ],
          account: { email: 'a@b.c', subscriptionType: 'Claude Pro' },
        },
      },
    })
    expect(state.status).toBe('ready')
    expect(state.commands).toEqual([
      { name: 'compact', description: 'Compact the conversation', argumentHint: '<instructions>' },
    ])
    expect(state.models[0]).toMatchObject({ value: 'opus', supportsAutoMode: true })
    expect(state.account?.subscriptionType).toBe('Claude Pro')
  })

  it('ignores events it does not know', () => {
    const state = createChatState()
    expect(reduceChatEvent(state, { type: 'rate_limit_event' })).toBe(state)
    expect(reduceChatEvent(state, null)).toBe(state)
  })
})

describe('historyToState', () => {
  it('rebuilds the visible conversation from a transcript', () => {
    const state = historyToState(createChatState(), [
      { type: 'user', message: { role: 'user', content: 'create hello.txt' }, uuid: 'u1' },
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'Write', input: {} }],
        },
      },
      toolResult,
      { type: 'assistant', message: { id: 'msg_2', content: [{ type: 'text', text: 'done' }] } },
      {
        type: 'user',
        message: {
          role: 'user',
          content: '<command-name>/compact</command-name>\n<command-args></command-args>',
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: '<local-command-stdout>Compacted</local-command-stdout>',
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'text', text: '[Request interrupted by user]' }],
        },
      },
    ])
    expect(state.items.map((item) => item.kind)).toEqual([
      'user',
      'assistant',
      'assistant',
      'user',
      'notice',
      'notice',
    ])
    expect(state.items[3]).toMatchObject({ kind: 'user', text: '/compact' })
    expect(state.items[5]).toMatchObject({ kind: 'notice', code: 'interrupted' })
    expect(state.toolResults.toolu_1?.content).toBe('File created successfully')
  })
})

describe('outgoing messages', () => {
  it('sends text and images as one user message', () => {
    expect(userMessage('look', [{ mediaType: 'image/png', data: 'AAA' }])).toEqual({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
          { type: 'text', text: 'look' },
        ],
      },
      parent_tool_use_id: null,
      session_id: '',
    })
  })

  it('answers a permission prompt in the control envelope', () => {
    const [request] = run(toolTurn).pending
    expect(permissionResponse(request, { behavior: 'allow' })).toEqual({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'req-1',
        response: {
          behavior: 'allow',
          updatedInput: { file_path: '/w/hello.txt', content: 'hi' },
          toolUseID: 'toolu_1',
        },
      },
    })
    expect(permissionResponse(request, { behavior: 'deny', message: 'no' }).response).toMatchObject(
      {
        response: { behavior: 'deny', message: 'no', toolUseID: 'toolu_1' },
      },
    )
  })
})

describe('launch args', () => {
  it('maps terminal flags to the chat starting mode and model', () => {
    expect(permissionModeFromArgs(['--dangerously-skip-permissions'])).toBe('bypassPermissions')
    expect(permissionModeFromArgs(['--permission-mode', 'plan'])).toBe('plan')
    expect(permissionModeFromArgs(['--permission-mode=acceptEdits'])).toBe('acceptEdits')
    expect(permissionModeFromArgs(['--permission-mode', 'nonsense'])).toBeNull()
    expect(modelFromArgs(['--model', 'opus'])).toBe('opus')
    expect(modelFromArgs(['--model=sonnet'])).toBe('sonnet')
    expect(modelFromArgs([])).toBeNull()
  })
})

describe('latestTodos', () => {
  it('returns the newest TodoWrite list of the main thread', () => {
    const state = run([
      {
        type: 'assistant',
        message: {
          id: 'a',
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'TodoWrite',
              input: { todos: [{ content: 'old', status: 'pending' }] },
            },
          ],
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'b',
          content: [
            {
              type: 'tool_use',
              id: 't2',
              name: 'TodoWrite',
              input: {
                todos: [{ content: 'new', status: 'in_progress', activeForm: 'Doing new' }],
              },
            },
          ],
        },
      },
    ])
    expect(latestTodos(state.items)).toEqual([
      { content: 'new', status: 'in_progress', activeForm: 'Doing new' },
    ])
  })
})

describe('context, MCP servers and effort', () => {
  it('reads the context window from a result and the MCP servers from init', () => {
    let state = reduceChatEvent(createChatState(), {
      type: 'system',
      subtype: 'init',
      model: 'claude-opus-4-7',
      mcp_servers: [
        { name: 'claude.ai Higgsfield AI', status: 'connected' },
        { name: 'claude.ai Canva', status: 'needs-auth' },
      ],
    })
    expect(state.mcpServers).toEqual([
      { name: 'claude.ai Higgsfield AI', status: 'connected' },
      { name: 'claude.ai Canva', status: 'needs-auth' },
    ])
    state = reduceChatEvent(state, {
      type: 'stream_event',
      event: {
        type: 'message_start',
        message: { id: 'm', usage: { input_tokens: 10, cache_read_input_tokens: 99_990 } },
      },
      parent_tool_use_id: null,
    })
    state = reduceChatEvent(state, {
      type: 'result',
      subtype: 'success',
      modelUsage: {
        'claude-haiku': { contextWindow: 200_000 },
        'claude-opus-4-7': { contextWindow: 400_000 },
      },
    })
    expect(state.contextWindow).toBe(400_000)
    expect(contextUsage(state)).toBe(0.25)
  })

  it('assumes a 1M window for a [1m] model until a result says otherwise', () => {
    const state = reduceChatEvent(createChatState(), {
      type: 'system',
      subtype: 'init',
      model: 'claude-opus-4-7[1m]',
    })
    expect(state.contextWindow).toBe(1_000_000)
  })

  it('keeps the effort levels each model supports', () => {
    const state = reduceChatEvent(createChatState(), {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'athena-init-1',
        response: {
          models: [
            { value: 'opus', displayName: 'Opus', supportedEffortLevels: ['low', 'high', 'max'] },
            { value: 'haiku', displayName: 'Haiku' },
          ],
        },
      },
    })
    expect(state.models.map((m) => m.effortLevels)).toEqual([['low', 'high', 'max'], []])
  })
})
