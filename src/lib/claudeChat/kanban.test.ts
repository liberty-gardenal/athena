import { describe, expect, it } from 'vitest'

import { KANBAN_PROMPT, kanbanCards, kanbanMessage, withKanbanPrompt } from './kanban'
import type { ChatItem, ChatTask } from './protocol'

const plan = (todos: { content: string; status: string; activeForm?: string }[]): ChatItem =>
  ({
    kind: 'assistant',
    id: 'a1',
    blocks: [{ type: 'tool_use', id: 't', name: 'TodoWrite', input: { todos } }],
    finalized: 1,
    streaming: false,
    parentToolUseId: null,
  }) as unknown as ChatItem

const task = (id: string, status: ChatTask['status']): ChatTask =>
  ({
    id,
    taskId: null,
    parentId: null,
    description: `agent ${id}`,
    agentType: 'codex',
    prompt: '',
    status,
    background: false,
    startedAt: 0,
    endedAt: null,
    tokens: 0,
    toolUses: 0,
    durationMs: 0,
    activity: 'Running tests',
    lastTool: null,
    summary: 'All green',
    model: 'codex',
  }) as ChatTask

describe('kanban', () => {
  it('lays the plan and the agents out in To do, Working and Done', () => {
    const cards = kanbanCards(
      [
        plan([
          { content: 'Login page', status: 'completed' },
          { content: 'API', status: 'in_progress', activeForm: 'Writing the API' },
          { content: 'Docs', status: 'pending' },
        ]),
      ],
      { x: task('x', 'running'), y: task('y', 'failed') },
      ['x', 'y'],
    )
    expect(cards.map((card) => [card.title, card.column])).toEqual([
      ['Login page', 'done'],
      ['API', 'working'],
      ['Docs', 'todo'],
      ['agent x', 'working'],
      ['agent y', 'done'],
    ])
    expect(cards[1].detail).toBe('Writing the API')
    expect(cards[3].detail).toBe('Running tests')
    expect(cards[4].failed).toBe(true)
  })

  it('turns card actions into [Kanban] messages', () => {
    const card = kanbanCards([plan([{ content: 'API', status: 'completed' }])], {}, [])[0]
    expect(kanbanMessage('comment', card, 'use 201')).toBe('[Kanban] About "API": use 201')
    expect(kanbanMessage('approve', card, '')).toBe('[Kanban] "API" is approved.')
    expect(kanbanMessage('redo', card, '')).toMatch(/^\[Kanban\] Redo "API": /)
  })

  it('adds its prompt to master mode, or alone', () => {
    const joined = withKanbanPrompt(['--append-system-prompt', 'LEAD'], true)
    expect(joined[1]).toBe(`LEAD\n\n${KANBAN_PROMPT}`)
    expect(withKanbanPrompt([], true)).toEqual(['--append-system-prompt', KANBAN_PROMPT])
    expect(withKanbanPrompt(['--x'], false)).toEqual(['--x'])
  })
})
