import { describe, expect, it } from 'vitest'

import type { ChatPermissionRequest } from './claudeChat/protocol'
import { chatSnapshot, chatSummaries, phoneDecision } from './remoteRelay'
import type { Project } from './types'

const projects = [
  {
    id: 'p',
    name: 'Website Xandy',
    terminals: [
      { id: 't', name: 'claude', tabs: [{ id: 'tab-1', name: 'Ajustes', cwd: '/code/site' }] },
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
      'athena-hermes-assistant',
    )
    expect(list.map((c) => c.id)).toEqual(['athena-hermes-assistant', 'tab-1'])
    expect(list[1]).toMatchObject({
      title: 'Ajustes',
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
