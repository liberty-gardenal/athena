import { describe, expect, it } from 'vitest'

import { createAcpDriver } from './acp'
import { createChatState, reduceChatEvent } from './protocol'

type Json = Record<string, unknown>

function session(sessionId?: string) {
  const sent: Json[] = []
  const fatal: string[] = []
  const driver = createAcpDriver({
    cwd: '/code',
    sessionId,
    write: (message) => sent.push(message),
    onFatal: (error) => fatal.push(error),
  })
  let state = { ...createChatState(), busy: true }
  const events: Json[] = []
  const feed = (raw: unknown) => {
    for (const event of driver.receive(raw)) {
      events.push(event as Json)
      state = reduceChatEvent(state, event)
    }
  }
  return { driver, sent, fatal, feed, events, state: () => state }
}

const update = (u: Json) => ({
  jsonrpc: '2.0',
  method: 'session/update',
  params: { sessionId: 's1', update: u },
})

describe('ACP driver', () => {
  it('opens a new session and sends prompts typed before it was ready', () => {
    const s = session()
    expect(s.sent[0]).toMatchObject({ id: 1, method: 'initialize' })
    s.driver.prompt([{ type: 'text', text: 'oi' }])
    s.feed({ jsonrpc: '2.0', id: 1, result: { agentCapabilities: { loadSession: true } } })
    expect(s.sent[1]).toMatchObject({ method: 'session/new', params: { cwd: '/code' } })
    s.feed({ jsonrpc: '2.0', id: 2, result: { sessionId: 's1' } })
    expect(s.state().sessionId).toBe('s1')
    expect(s.sent[2]).toMatchObject({
      method: 'session/prompt',
      params: { sessionId: 's1', prompt: [{ type: 'text', text: 'oi' }] },
    })
  })

  it('resumes a saved conversation and falls back to a new one when it is gone', () => {
    const s = session('old')
    s.feed({ jsonrpc: '2.0', id: 1, result: { agentCapabilities: { loadSession: true } } })
    expect(s.sent[1]).toMatchObject({ method: 'session/load', params: { sessionId: 'old' } })
    s.feed({ jsonrpc: '2.0', id: 2, error: { code: -32602, message: 'Unknown sessionId' } })
    expect(s.sent[2]).toMatchObject({ method: 'session/new' })
  })

  it('draws a loaded conversation without leaving the chat busy', () => {
    const s = session('old')
    s.feed({ jsonrpc: '2.0', id: 1, result: { agentCapabilities: { loadSession: true } } })
    s.feed({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
      },
    })
    s.feed({ jsonrpc: '2.0', id: 2, result: { sessionId: 'old' } })
    const replayed = s.events.find((event) => event.type === 'stream_event')
    expect(replayed).toMatchObject({ athena_replay: true, event: { type: 'message_start' } })
    expect(reduceChatEvent(createChatState(), replayed).busy).toBe(false)
  })

  it('hands the Second Brain server to the agent on new and resumed sessions', () => {
    const brain = { name: 'brain', command: '/app/athena-brain', args: ['serve'], env: [] }
    const sent: Json[] = []
    const driver = createAcpDriver({
      cwd: '/code',
      sessionId: 'old',
      mcpServers: [brain],
      write: (message) => sent.push(message),
      onFatal: () => undefined,
    })
    driver.receive({ jsonrpc: '2.0', id: 1, result: { agentCapabilities: { loadSession: true } } })
    expect(sent[1]).toMatchObject({ method: 'session/load', params: { mcpServers: [brain] } })
    driver.receive({ jsonrpc: '2.0', id: 2, error: { code: -32602, message: 'gone' } })
    expect(sent[2]).toMatchObject({ method: 'session/new', params: { mcpServers: [brain] } })
    expect(session().sent).toHaveLength(1)
  })

  it('draws a turn: thinking, text, a command with its output, a plan and the end', () => {
    const s = session()
    s.feed({ jsonrpc: '2.0', id: 1, result: {} })
    s.feed({ jsonrpc: '2.0', id: 2, result: { sessionId: 's1' } })
    s.driver.prompt([{ type: 'text', text: 'liste' }])
    s.feed(
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'pensando' } }),
    )
    s.feed(
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Vou ' } }),
    )
    s.feed(
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'listar.' } }),
    )
    s.feed(
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'c1',
        title: 'ls -la',
        kind: 'execute',
        status: 'pending',
        rawInput: { command: 'ls -la' },
      }),
    )
    s.feed(
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }],
      }),
    )
    s.feed(update({ sessionUpdate: 'plan', entries: [{ content: 'Listar', status: 'completed' }] }))
    s.feed({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } })

    const state = s.state()
    const [text, call] = state.items.filter((item) => item.kind === 'assistant')
    expect(text.kind === 'assistant' && text.blocks).toEqual([
      { type: 'thinking', text: 'pensando' },
      { type: 'text', text: 'Vou listar.' },
    ])
    expect(call.kind === 'assistant' && call.blocks[0]).toMatchObject({
      name: 'Bash',
      input: { command: 'ls -la' },
    })
    expect(state.toolResults['acp-tool-c1']).toEqual({ content: 'a.txt', isError: false })
    expect(state.busy).toBe(false)
    expect(state.items.at(-1)).toMatchObject({ kind: 'result', isError: false })
  })

  it('asks for permission and answers with the option the person picked', () => {
    const s = session()
    s.feed({
      jsonrpc: '2.0',
      id: 41,
      method: 'session/request_permission',
      params: {
        sessionId: 's1',
        toolCall: {
          toolCallId: 'c2',
          title: 'rm -rf build',
          kind: 'execute',
          rawInput: { command: 'rm -rf build' },
        },
        options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
          { optionId: 'always', name: 'Always', kind: 'allow_always' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      },
    })
    const prompt = s.state().pending[0]
    expect(prompt).toMatchObject({ toolName: 'Bash', input: { command: 'rm -rf build' } })
    expect(s.driver.ownsPermission(prompt.requestId)).toBe(true)

    s.driver.answerPermission(prompt.requestId, { behavior: 'allow', updatedPermissions: [{}] })
    expect(s.sent.at(-1)).toEqual({
      jsonrpc: '2.0',
      id: 41,
      result: { outcome: { outcome: 'selected', optionId: 'always' } },
    })
  })

  it('reports a session the agent refuses, such as a signed-out account', () => {
    const s = session()
    s.feed({ jsonrpc: '2.0', id: 1, result: {} })
    s.feed({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'Authentication required' } })
    expect(s.fatal).toEqual(['Authentication required'])
  })

  it('refuses file and terminal requests it never offered', () => {
    const s = session()
    s.feed({ jsonrpc: '2.0', id: 7, method: 'fs/read_text_file', params: { path: '/etc/passwd' } })
    expect(s.sent.at(-1)).toMatchObject({ id: 7, error: { code: -32601 } })
  })
  it('offers the agent models and switches the session to the one picked', () => {
    const s = session()
    s.feed({ jsonrpc: '2.0', id: 1, result: {} })
    s.feed({
      jsonrpc: '2.0',
      id: 2,
      result: {
        sessionId: 's1',
        models: {
          currentModelId: 'openrouter:anthropic/claude-sonnet-5',
          availableModels: [
            { modelId: 'openrouter:anthropic/claude-sonnet-5', name: 'Claude Sonnet 5' },
            { modelId: 'nous:hermes-5', name: 'Hermes 5' },
          ],
        },
      },
    })
    expect(s.state().models.map((m) => m.value)).toEqual([
      'openrouter:anthropic/claude-sonnet-5',
      'nous:hermes-5',
    ])
    expect(s.state().activeModel).toBe('openrouter:anthropic/claude-sonnet-5')

    s.driver.setModel('nous:hermes-5')
    expect(s.sent.at(-1)).toMatchObject({
      method: 'session/set_model',
      params: { sessionId: 's1', modelId: 'nous:hermes-5' },
    })
    s.feed({ jsonrpc: '2.0', id: 3, result: {} })
    expect(s.state().activeModel).toBe('nous:hermes-5')
  })

  it('moves a session off the unresolved auto: placeholder to a real model', () => {
    const s = session()
    s.feed({ jsonrpc: '2.0', id: 1, result: {} })
    s.feed({
      jsonrpc: '2.0',
      id: 2,
      result: {
        sessionId: 's1',
        models: {
          currentModelId: 'auto:anthropic/claude-opus-4.6',
          availableModels: [
            { modelId: 'auto:anthropic/claude-opus-4.6', name: 'auto' },
            { modelId: 'anthropic:claude-sonnet-5', name: 'Claude Sonnet 5' },
          ],
        },
      },
    })
    expect(s.sent.at(-1)).toMatchObject({
      method: 'session/set_model',
      params: { modelId: 'anthropic:claude-sonnet-5' },
    })
  })
})
