import { describe, expect, it } from 'vitest'

import type { ChatPermissionRequest } from './claudeChat/protocol'
import { chatMeta, chatSnapshot, chatSummaries, phoneDecision, projectChats } from './remoteRelay'
import type { Project } from './types'

const projects = [
  {
    id: 'p',
    name: 'Website Xandy',
    terminals: [
      {
        id: 't',
        name: 'claude',
        tabs: [{ id: 'tab-1', type: 'claude', name: 'Ajustes', cwd: '/code/site' }],
      },
    ],
  },
] as unknown as Project[]

function chat(overrides: Record<string, unknown> = {}) {
  return {
    agent: 'claude',
    status: 'ready',
    busy: false,
    generation: 1,
    toolResults: {},
    pending: [],
    items: [
      { kind: 'user', text: 'rode os testes' },
      {
        kind: 'assistant',
        blocks: [
          { type: 'text', text: 'Vou rodar.' },
          { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'npm test' } },
        ],
      },
    ],
    ...overrides,
  }
}

const ask: ChatPermissionRequest = {
  requestId: 'r1',
  toolName: 'Bash',
  input: { command: 'rm -rf build' },
  suggestions: [{ type: 'addRules' } as never],
}

describe('chatSummaries', () => {
  it('lists running chats with their place, putting the ones waiting on you first', () => {
    const list = chatSummaries(
      {
        'tab-1': chat(),
        'athena-hermes-assistant': chat({ agent: 'hermes', pending: [ask] }),
        closed: chat({ generation: null, items: [] }),
      },
      projects,
      (id) => (id === 'athena-hermes-assistant' ? 'Hermes' : null),
    )
    expect(list.map((c) => c.id)).toEqual(['athena-hermes-assistant', 'tab-1'])
    expect(list[1]).toMatchObject({
      title: 'Ajustes - WX',
      project: 'Website Xandy',
      projectId: 'p',
      assistant: false,
      preview: 'Vou rodar.',
    })
    expect(list[0]).toMatchObject({ assistant: true, projectId: null })
  })
})

describe('chatSnapshot', () => {
  it('draws turns, tool lines with their state, and open permission prompts', () => {
    const snapshot = chatSnapshot(
      chat({ busy: true, pending: [ask], toolResults: {} }),
      '/code/site',
    )
    expect(snapshot.items[0]).toEqual({ kind: 'user', text: 'rode os testes' })
    const assistant = snapshot.items[1]
    expect(assistant.kind === 'assistant' && assistant.blocks[1]).toMatchObject({
      type: 'tool',
      state: 'running',
    })
    expect(snapshot.pending[0]).toMatchObject({ requestId: 'r1', detail: 'rm -rf build' })
  })
})

describe('phoneDecision', () => {
  it('maps Permitir, Sempre and Negar', () => {
    expect(phoneDecision(ask, 'allow')).toEqual({ behavior: 'allow' })
    expect(phoneDecision(ask, 'always')).toEqual({
      behavior: 'allow',
      updatedPermissions: [{ type: 'addRules' }],
    })
    expect(phoneDecision({ ...ask, requestId: 'acp:7', suggestions: [] }, 'always')).toMatchObject({
      updatedPermissions: [{ type: 'acpAllowAlways' }],
    })
    expect(phoneDecision(ask, 'deny').behavior).toBe('deny')
  })
})

describe('phone details', () => {
  it('unfolds the latest tools with their command, edit and output', () => {
    const { items } = chatSnapshot(
      chat({
        toolResults: { c1: { content: 'all 12 tests passed', isError: false } },
        items: [
          {
            kind: 'assistant',
            blocks: [
              { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'npm test' } },
              {
                type: 'tool_use',
                id: 'e1',
                name: 'Edit',
                input: { file_path: '/code/site/a.ts', old_string: 'one', new_string: 'two' },
              },
            ],
          },
        ],
      }),
      '/code/site',
    )
    const blocks = (items[0] as { blocks: Record<string, unknown>[] }).blocks
    expect(blocks[0]).toMatchObject({ detail: 'npm test', output: 'all 12 tests passed' })
    expect(blocks[1]).toMatchObject({ detail: '- one\n+ two' })
  })

  it('tells the model, mode, context, plan and agents at work', () => {
    const meta = chatMeta({
      ...chat(),
      modelChoice: 'opus',
      models: [{ value: 'opus', displayName: 'Opus', supportsAutoMode: true }],
      permissionMode: 'plan',
      contextTokens: 50_000,
      contextWindow: 200_000,
      tasks: {
        a: {
          id: 'a',
          taskId: null,
          parentId: null,
          description: 'Find the routes',
          agentType: 'scout',
          prompt: '',
          status: 'running',
          background: false,
          startedAt: 1,
          endedAt: null,
          tokens: 0,
          toolUses: 0,
          durationMs: 0,
          activity: '',
          lastTool: null,
          summary: '',
          model: 'haiku',
        },
      },
      items: [
        {
          kind: 'assistant',
          blocks: [
            {
              type: 'tool_use',
              id: 'todo',
              name: 'TodoWrite',
              input: { todos: [{ content: 'Write tests', status: 'in_progress' }] },
            },
          ],
        },
      ],
    })
    expect(meta).toMatchObject({
      model: 'opus',
      models: [{ value: 'opus', name: 'Opus' }],
      mode: 'plan',
      context: 25,
      tasks: [{ description: 'Find the routes', agent: 'haiku', status: 'running' }],
      todos: [{ content: 'Write tests', status: 'in_progress' }],
    })
    expect(meta.modes).toContain('auto')
  })

  it('lists every chat tab of each project, running or not', () => {
    const list = projectChats(
      [
        {
          id: 'p',
          name: 'Site',
          terminals: [
            {
              id: 't1',
              name: 'claude',
              tabs: [
                { id: 'a', type: 'claude', name: 'Ajustes', cwd: '/s' },
                { id: 'b', type: 'shell', name: 'zsh', cwd: '/s' },
                { id: 'c', type: 'codex', name: 'codex', cwd: '/s', view: 'terminal' },
              ],
            },
            {
              id: 't2',
              name: 'off',
              disabled: true,
              tabs: [{ id: 'd', type: 'claude', name: 'x' }],
            },
          ],
        },
        { id: 'q', name: 'Empty', terminals: [] },
      ] as unknown as Project[],
      { a: chat({ busy: true }) },
    )
    expect(list).toEqual([
      {
        id: 'p',
        name: 'Site',
        chats: [{ id: 'a', title: 'Ajustes - SITE', agent: 'claude', running: true, busy: true }],
      },
    ])
  })
})
