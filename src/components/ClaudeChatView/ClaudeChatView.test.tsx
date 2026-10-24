import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Project, SubTab } from '../../lib/types'
import { useClaudeChatStore } from '../../stores/claudeChatStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { ClaudeChatView } from '.'

const listeners = new Map<string, (event: { payload: unknown }) => void>()
const sent: unknown[] = []

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    listeners.set(name, handler)
    return () => listeners.delete(name)
  }),
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string, args: Record<string, unknown>) => {
    switch (command) {
      case 'claude_chat_start':
        return { generation: 1, resumed: false, program: '/bin/claude' }
      case 'claude_chat_running':
        return 1
      case 'claude_chat_history':
        return []
      case 'claude_chat_send':
        sent.push(args.message)
        return undefined
      default:
        return undefined
    }
  }),
}))

const TAB: SubTab = { id: 'tab1', type: 'claude', name: 'claude', cwd: '/repo', ptyId: null }

function emit(event: unknown) {
  act(() => {
    listeners.get('claude-chat://event/tab1')?.({ payload: JSON.stringify(event) })
  })
}

function stream(event: Record<string, unknown>) {
  return { type: 'stream_event', event, parent_tool_use_id: null }
}

async function mount() {
  render(
    <ClaudeChatView
      projectId="p"
      terminalId="t"
      tab={TAB}
      cwd="/repo"
      extraArgs={[]}
      terminalTheme="dark"
      onTurnComplete={() => undefined}
    />,
  )
  await waitFor(() => expect(useClaudeChatStore.getState().chats.tab1?.generation).toBe(1))
  emit({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'athena-init-1',
      response: {
        commands: [{ name: 'compact', description: 'Compact the conversation' }],
        models: [
          { value: 'default', displayName: 'Default (recommended)', description: 'Sonnet' },
          { value: 'opus', displayName: 'Opus', description: 'Most capable' },
        ],
        account: { subscriptionType: 'Claude Pro' },
      },
    },
  })
  emit({
    type: 'system',
    subtype: 'init',
    session_id: 'sess-1',
    model: 'claude-sonnet',
    permissionMode: 'default',
  })
}

beforeEach(async () => {
  listeners.clear()
  sent.length = 0
  await useClaudeChatStore.getState().dispose('tab1')
  // Chats of tabs that are not in any project are ended, so the tab has to exist.
  const project = {
    id: 'p',
    terminals: [{ id: 't', disabled: false, tabs: [TAB], activeTabId: TAB.id }],
  } as unknown as Project
  useProjectsStore.setState({ projects: [project] })
})

describe('ClaudeChatView', () => {
  it('renders streamed Markdown and tool cards', async () => {
    await mount()
    expect(await screen.findByText('Claude Pro')).toBeInTheDocument()

    emit(stream({ type: 'message_start', message: { id: 'm1' } }))
    emit(
      stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    )
    emit(
      stream({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Hello **world**' },
      }),
    )
    // Claude closes blocks in order: the text first, then the tool call.
    emit({
      type: 'assistant',
      message: { id: 'm1', content: [{ type: 'text', text: 'Hello **world**' }] },
    })
    emit({
      type: 'assistant',
      message: {
        id: 'm1',
        content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm test' } }],
      },
    })

    await waitFor(() => expect(screen.getByText('world').tagName).toBe('STRONG'))
    expect(screen.getByText('npm test')).toBeInTheDocument()
  })

  it('answers a permission prompt from its buttons', async () => {
    await mount()
    emit({
      type: 'control_request',
      request_id: 'req-9',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        input: { command: 'rm -rf build' },
        tool_use_id: 'tu9',
        permission_suggestions: [],
      },
    })
    await waitFor(() => expect(screen.getByText('Allow Claude to use Bash?')).toBeInTheDocument())
    expect(screen.getByText('rm -rf build')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(sent).toContainEqual({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'req-9',
        response: {
          behavior: 'allow',
          updatedInput: { command: 'rm -rf build' },
          toolUseID: 'tu9',
        },
      },
    })
    await waitFor(() => expect(screen.queryByText('Allow Claude to use Bash?')).toBeNull())
  })

  it('sends a typed message and cycles the permission mode', async () => {
    await mount()
    const input = document.querySelector<HTMLTextAreaElement>('textarea[data-chat-input]')!
    fireEvent.change(input, { target: { value: 'fix the build' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'fix the build' }] },
      }),
    )
    expect(await screen.findByText('fix the build')).toBeInTheDocument()

    fireEvent.keyDown(input, { key: 'Tab', shiftKey: true })
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'control_request',
        request: { subtype: 'set_permission_mode', mode: 'acceptEdits' },
      }),
    )
  })

  it('offers slash commands from the session', async () => {
    await mount()
    const input = document.querySelector<HTMLTextAreaElement>('textarea[data-chat-input]')!
    fireEvent.change(input, { target: { value: '/comp' } })
    expect(await screen.findByText('/compact')).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Tab' })
    expect(input.value).toBe('/compact ')
  })
})
