import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import type { ChatTask } from '../../lib/claudeChat/protocol'
import { AgentStrip } from './AgentMap'
import { formatElapsed, modelShortName, orderedTasks } from './agentTasks'

function task(id: string, patch: Partial<ChatTask> = {}): ChatTask {
  return {
    id,
    taskId: null,
    parentId: null,
    description: id,
    agentType: 'scout',
    prompt: 'Find it',
    status: 'completed',
    background: false,
    startedAt: 0,
    endedAt: 1000,
    tokens: 1500,
    toolUses: 2,
    durationMs: 64_000,
    activity: '',
    lastTool: null,
    summary: '',
    model: 'claude-fable-5-1',
    ...patch,
  }
}

describe('agent map helpers', () => {
  it('names models the way people know them', () => {
    expect(modelShortName('claude-opus-5-5')).toBe('Opus 5.5')
    expect(modelShortName('claude-fable-5-1')).toBe('Fable 5.1')
    expect(modelShortName('fable')).toBe('Fable')
    expect(modelShortName(null)).toBeNull()
    expect(formatElapsed(64_000)).toBe('1m 04s')
    expect(formatElapsed(4_400)).toBe('4s')
  })

  it('puts each agent right under the one that started it', () => {
    const tasks = {
      a: task('a'),
      b: task('b'),
      a1: task('a1', { parentId: 'a' }),
      orphan: task('orphan', { parentId: 'gone' }),
    }
    expect(
      orderedTasks(tasks, ['a', 'b', 'a1', 'orphan']).map(
        ({ task, depth }) => `${task.id}:${depth}`,
      ),
    ).toEqual(['a:0', 'a1:1', 'b:0', 'orphan:0'])
  })
})

describe('AgentStrip', () => {
  const lead = { name: 'Claude', model: 'claude-opus-5-5', contextTokens: 134_800 }

  it('stays hidden until an agent starts', () => {
    const { container } = render(<AgentStrip tasks={{}} order={[]} lead={lead} toolResults={{}} />)
    expect(container.firstChild).toBeNull()
  })

  it('opens the map and the details of one agent', () => {
    const tasks = {
      x: task('x', { description: 'Search the vault', status: 'running', endedAt: null }),
      y: task('y', { description: 'Review the diff', model: 'claude-opus-5-5' }),
    }
    render(
      <AgentStrip
        tasks={tasks}
        order={['x', 'y']}
        lead={lead}
        toolResults={{ y: { content: 'No bugs found.', isError: false } }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /2/ }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByText('Opus 5.5 · 134.8k tokens in context')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Review the diff'))
    expect(screen.getByText('No bugs found.')).toBeInTheDocument()
    expect(screen.getByText('Opus 5.5')).toBeInTheDocument()
  })
})
