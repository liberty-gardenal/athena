import { describe, expect, it } from 'vitest'

import { createChatState, historyToState, reduceChatEvent, stopRunningTasks } from './protocol'

const agentCall = (id: string, input: Record<string, unknown>, parent: string | null = null) => ({
  type: 'assistant',
  parent_tool_use_id: parent,
  message: {
    id: `m-${id}`,
    content: [{ type: 'tool_use', id, name: 'Agent', input }],
  },
})

// The sequence Claude Code 2.1.310 printed for one `lister` subagent (trimmed).
const LIVE = [
  agentCall('toolu_1', {
    description: 'List files in working folder',
    subagent_type: 'lister',
    prompt: 'List the files.',
    model: 'fable',
  }),
  {
    type: 'system',
    subtype: 'task_started',
    task_id: 'a02a',
    tool_use_id: 'toolu_1',
    description: 'List files in working folder',
    subagent_type: 'lister',
    is_backgrounded: false,
    prompt: 'List the files.',
  },
  {
    type: 'system',
    subtype: 'task_progress',
    task_id: 'a02a',
    tool_use_id: 'toolu_1',
    description: 'Running List entries in the working directory',
    usage: { total_tokens: 49257, tool_uses: 1, duration_ms: 2889 },
    last_tool_name: 'Bash',
  },
  {
    type: 'system',
    subtype: 'task_updated',
    task_id: 'a02a',
    patch: { status: 'completed', end_time: 1792955904378 },
  },
  {
    type: 'system',
    subtype: 'task_notification',
    task_id: 'a02a',
    tool_use_id: 'toolu_1',
    status: 'completed',
    summary: 'a.txt\nb.txt',
    usage: { total_tokens: 55341, tool_uses: 1, duration_ms: 4475 },
  },
  {
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt\nb.txt' }],
    },
    tool_use_result: {
      status: 'completed',
      resolvedModel: 'claude-fable-5-1',
      totalDurationMs: 4481,
      totalTokens: 55341,
      totalToolUseCount: 1,
    },
  },
]

describe('subagent tasks', () => {
  it('follows a subagent from the Agent call to its result', () => {
    let state = createChatState()
    state = reduceChatEvent(state, LIVE[0])
    expect(state.tasks.toolu_1).toMatchObject({
      status: 'running',
      model: 'fable',
      agentType: 'lister',
    })
    state = reduceChatEvent(state, LIVE[1])
    state = reduceChatEvent(state, LIVE[2])
    expect(state.tasks.toolu_1).toMatchObject({
      taskId: 'a02a',
      tokens: 49257,
      lastTool: 'Bash',
      activity: 'Running List entries in the working directory',
    })
    for (const event of LIVE.slice(3)) state = reduceChatEvent(state, event)
    expect(state.taskOrder).toEqual(['toolu_1'])
    expect(state.tasks.toolu_1).toMatchObject({
      status: 'completed',
      summary: 'a.txt\nb.txt',
      tokens: 55341,
      durationMs: 4481,
      model: 'claude-fable-5-1',
    })
  })

  it('nests an agent started by another agent and marks failures', () => {
    let state = createChatState()
    state = reduceChatEvent(state, agentCall('lead', { description: 'Plan' }))
    state = reduceChatEvent(state, agentCall('child', { description: 'Search' }, 'lead'))
    expect(state.tasks.child.parentId).toBe('lead')
    state = reduceChatEvent(state, {
      type: 'user',
      parent_tool_use_id: 'lead',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'child', is_error: true, content: 'x' }],
      },
    })
    expect(state.tasks.child.status).toBe('failed')
    expect(state.tasks.lead.status).toBe('running')
  })

  it('keeps a background agent running after its launch returns', () => {
    let state = reduceChatEvent(
      createChatState(),
      agentCall('bg', { description: 'Watch', run_in_background: true }),
    )
    state = reduceChatEvent(state, {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'bg', content: 'launched' }] },
      tool_use_result: { status: 'async_launched' },
    })
    expect(state.tasks.bg).toMatchObject({ status: 'running', background: true })
  })

  const launchBackground = () => {
    let state = reduceChatEvent(
      createChatState(),
      agentCall('toolu_bg', { description: 'Minijogo de pesca', run_in_background: true }),
    )
    state = reduceChatEvent(state, {
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_bg', content: 'Async agent launched' },
        ],
      },
      tool_use_result: { isAsync: true, status: 'async_launched', agentId: 'acf851f5878af5653' },
    })
    return state
  }

  const notification = (status: string) =>
    [
      '<task-notification>',
      '<task-id>acf851f5878af5653</task-id>',
      '<tool-use-id>toolu_bg</tool-use-id>',
      `<status>${status}</status>`,
      '<summary>Agent "Minijogo de pesca" finished</summary>',
      '</task-notification>',
    ].join('\n')

  it('ends a background agent when its notification reaches the lead', () => {
    const state = reduceChatEvent(launchBackground(), {
      type: 'user',
      message: { role: 'user', content: notification('completed') },
    })
    expect(state.tasks.toolu_bg).toMatchObject({
      status: 'completed',
      taskId: 'acf851f5878af5653',
      summary: 'Agent "Minijogo de pesca" finished',
    })
    expect(state.tasks.toolu_bg.endedAt).not.toBeNull()
    expect(state.items.filter((item) => item.kind === 'user')).toHaveLength(0)
  })

  it('stops a background agent the lead stops, even when the CLI no longer knows it', () => {
    const state = reduceChatEvent(launchBackground(), {
      type: 'assistant',
      message: {
        id: 'm-stop',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_stop',
            name: 'TaskStop',
            input: { task_id: 'acf851f5878af5653' },
          },
        ],
      },
    })
    expect(state.tasks.toolu_bg.status).toBe('stopped')
  })

  it('stops every running agent when its process is gone', () => {
    const state = stopRunningTasks(launchBackground(), 1000)
    expect(state.tasks.toolu_bg).toMatchObject({ status: 'stopped', endedAt: 1000 })
  })

  it('reads a transcript: notified background agents end, the rest stopped with the session', () => {
    const state = historyToState(createChatState(), [
      {
        ...agentCall('toolu_bg', { description: 'Minijogo de pesca', run_in_background: true }),
        timestamp: '2026-10-26T20:48:02.721Z',
      },
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'toolu_bg', content: 'launched' }],
        },
        toolUseResult: { status: 'async_launched', agentId: 'acf851f5878af5653' },
      },
      { ...agentCall('toolu_bg2', { description: 'Orphan', run_in_background: true }) },
      { type: 'user', message: { role: 'user', content: `${notification('completed')}\n` } },
      { type: 'user', message: { role: 'user', content: 'and now the menu' }, uuid: 'u9' },
    ])
    expect(state.tasks.toolu_bg.status).toBe('completed')
    expect(state.tasks.toolu_bg2.status).toBe('stopped')
    const users = state.items.filter((item) => item.kind === 'user')
    expect(users.map((item) => item.kind === 'user' && item.text)).toEqual(['and now the menu'])
  })

  it('draws a task handed to a cousin agent and ends it with its result', () => {
    let state = reduceChatEvent(createChatState(), {
      type: 'assistant',
      message: {
        id: 'm-cousin',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_c',
            name: 'mcp__cousins__cousin_run',
            input: {
              agent: 'codex',
              task: 'Write tests for parser.ts\nCover the edge cases',
              mode: 'write',
            },
          },
        ],
      },
    })
    expect(state.tasks.toolu_c).toMatchObject({
      status: 'running',
      agentType: 'codex',
      model: 'codex',
      description: 'Write tests for parser.ts',
    })
    state = reduceChatEvent(state, {
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'toolu_c', content: 'codex finished' }],
      },
    })
    expect(state.tasks.toolu_c.status).toBe('completed')
  })

  it('rebuilds agents from a transcript, dated, and stops the unanswered ones', () => {
    const state = historyToState(createChatState(), [
      { ...agentCall('done', { description: 'Read' }), timestamp: '2026-10-25T10:00:00.000Z' },
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'done', content: 'ok' }] },
        toolUseResult: {
          status: 'completed',
          resolvedModel: 'claude-opus-5-5',
          totalTokens: 900,
          totalDurationMs: 3000,
        },
      },
      { ...agentCall('cut', { description: 'Cut off' }), timestamp: '2026-10-25T10:01:00.000Z' },
    ])
    expect(state.tasks.done).toMatchObject({
      status: 'completed',
      model: 'claude-opus-5-5',
      startedAt: Date.parse('2026-10-25T10:00:00.000Z'),
    })
    expect(state.tasks.cut.status).toBe('stopped')
  })

  it('keeps background shell commands off the map', () => {
    let state = createChatState()
    state = reduceChatEvent(state, {
      type: 'system',
      subtype: 'task_started',
      task_id: 'b1',
      tool_use_id: 'toolu_bash',
      description: 'Start dev server and test auth',
      task_type: 'local_bash',
    })
    state = reduceChatEvent(state, {
      type: 'system',
      subtype: 'task_notification',
      task_id: 'b1',
      tool_use_id: 'toolu_bash',
      status: 'completed',
    })
    expect(state.taskOrder).toEqual([])
    state = reduceChatEvent(state, {
      type: 'system',
      subtype: 'task_started',
      task_id: 'a1',
      tool_use_id: 'toolu_agent',
      description: 'Research',
      task_type: 'local_agent',
    })
    expect(state.taskOrder).toEqual(['toolu_agent'])
  })

  it('ignores other tools and task events for unknown agents', () => {
    let state = reduceChatEvent(createChatState(), {
      type: 'assistant',
      message: { id: 'm', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] },
    })
    state = reduceChatEvent(state, {
      type: 'system',
      subtype: 'task_updated',
      task_id: 'nope',
      patch: {},
    })
    expect(state.taskOrder).toEqual([])
  })
})
