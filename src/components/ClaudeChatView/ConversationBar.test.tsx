import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/tauri', () => ({
  listClaudeSessions: vi.fn(async () => [
    {
      id: 'old',
      title: 'Refatorar a sidebar',
      first_user_prompt: 'sidebar',
      message_count: 4,
      modified_at_ms: Date.now() - 3_600_000,
      size_bytes: 10,
    },
    {
      id: 'current',
      title: 'Conversa atual',
      first_user_prompt: 'oi',
      message_count: 2,
      modified_at_ms: Date.now(),
      size_bytes: 10,
    },
    {
      id: 'elsewhere',
      title: 'Ação no Studio',
      first_user_prompt: 'studio',
      message_count: 2,
      modified_at_ms: Date.now() - 60_000,
      size_bytes: 10,
    },
  ]),
}))

import { ConversationBar } from './ConversationBar'

function renderBar(overrides: Partial<Parameters<typeof ConversationBar>[0]> = {}) {
  const props = {
    cwd: '/repo',
    sessionId: 'current',
    canBrowse: true,
    busy: false,
    historyOpen: true,
    openElsewhere: new Set(['elsewhere']),
    onHistoryOpenChange: vi.fn(),
    onNew: vi.fn(),
    onOpen: vi.fn(),
    ...overrides,
  }
  render(<ConversationBar {...props} />)
  return props
}

describe('ConversationBar', () => {
  it('lists past conversations newest first and opens the one picked', async () => {
    const props = renderBar()
    const options = await screen.findAllByRole('option')
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringContaining('Conversa atual'),
      expect.stringContaining('Ação no Studio'),
      expect.stringContaining('Refatorar a sidebar'),
    ])
    fireEvent.click(options[2])
    expect(props.onOpen).toHaveBeenCalledWith('old')
    expect(props.onHistoryOpenChange).toHaveBeenCalledWith(false)
  })

  it('filters without accents and does not reopen the current conversation', async () => {
    const props = renderBar()
    await screen.findAllByRole('option')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'acao' } })
    expect(screen.getAllByRole('option')).toHaveLength(1)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } })
    fireEvent.click(screen.getAllByRole('option')[0])
    expect(props.onOpen).not.toHaveBeenCalled()
  })

  it('cannot start a new conversation mid-turn', () => {
    const props = renderBar({ busy: true, historyOpen: false })
    const button = screen.getAllByRole('button')[0]
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(props.onNew).not.toHaveBeenCalled()
  })
})
