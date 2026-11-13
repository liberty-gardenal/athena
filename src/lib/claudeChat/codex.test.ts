import { describe, expect, it } from 'vitest'

import { codexCommand, codexFileChange, codexInput, codexPolicy, createCodexDriver } from './codex'
import { createChatState, reduceChatEvent } from './protocol'

type Json = Record<string, unknown>

function harness(options: { sessionId?: string; mode?: string } = {}) {
  const sent: Json[] = []
  const fatal: string[] = []
  const driver = createCodexDriver({
    cwd: '/repo',
    sessionId: options.sessionId,
    settings: () => ({ model: 'gpt-6.1-sol', effort: 'high', permissionMode: options.mode }),
    write: (message) => sent.push(message),
    onFatal: (error) => fatal.push(error),
    config: { 'mcp_servers.screen': { command: '/bin/screen', args: ['serve'] } },
  })
  let state = createChatState()
  const feed = (...messages: Json[]) => {
    for (const message of messages) {
      for (const event of driver.receive(message)) state = reduceChatEvent(state, event)
    }
    return state
  }
  const last = (method: string) => [...sent].reverse().find((m) => m.method === method)
  return { driver, sent, fatal, feed, last, state: () => state }
}

/** Initialize and open a fresh thread. */
function open(h: ReturnType<typeof harness>) {
  h.feed({ id: 1, result: {} })
  const start = h.last('thread/start') as Json
  h.feed({ id: start.id, result: { thread: { id: 'thread-1' }, model: 'gpt-6.1-sol' } })
}

describe('codex driver', () => {
  it('opens a thread with the mode, Athena servers and the jsonrpc envelope', () => {
    const h = harness()
    expect(h.sent[0]).toMatchObject({ jsonrpc: '2.0', method: 'initialize' })
    h.feed({ id: 1, result: {} })
    expect(h.sent.map((m) => m.method)).toEqual([
      'initialize',
      'initialized',
      'model/list',
      'thread/start',
    ])
    expect(h.last('thread/start')?.params).toEqual({
      cwd: '/repo',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      config: { 'mcp_servers.screen': { command: '/bin/screen', args: ['serve'] } },
    })
    const start = h.last('thread/start') as Json
    const state = h.feed({
      id: start.id,
      result: { thread: { id: 'thread-1' }, model: 'gpt-6.1-sol' },
    })
    expect(state.sessionId).toBe('thread-1')
    expect(state.activeModel).toBe('gpt-6.1-sol')
    expect(state.status).toBe('ready')
  })

  it('queues a prompt until the thread exists, then sends it with the turn settings', () => {
    const h = harness({ mode: 'plan' })
    h.driver.prompt([{ type: 'text', text: 'hi' }])
    expect(h.last('turn/start')).toBeUndefined()
    open(h)
    expect(h.last('turn/start')?.params).toEqual({
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'hi', text_elements: [] }],
      approvalPolicy: 'on-request',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      model: 'gpt-6.1-sol',
      effort: 'high',
    })
  })

  it('resumes a known thread and replays its turns', () => {
    const h = harness({ sessionId: 'thread-9' })
    h.feed({ id: 1, result: {} })
    const resume = h.last('thread/resume') as Json
    expect(resume.params).toMatchObject({ threadId: 'thread-9', cwd: '/repo' })
    const state = h.feed({
      id: resume.id,
      result: {
        model: 'gpt-6.1-sol',
        thread: {
          id: 'thread-9',
          turns: [
            {
              items: [
                { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'list files' }] },
                {
                  type: 'commandExecution',
                  id: 'c1',
                  command: "/bin/zsh -lc 'ls'",
                  status: 'completed',
                  aggregatedOutput: 'a.txt\n',
                  exitCode: 0,
                },
                { type: 'agentMessage', id: 'm1', text: 'One file.' },
              ],
            },
          ],
        },
      },
    })
    const kinds = state.items.map((item) => item.kind)
    expect(kinds).toEqual(['user', 'assistant', 'assistant'])
    // A redrawn history is not a turn in progress.
    expect(state.busy).toBe(false)
    expect(state.toolResults['codex-tool-c1']).toMatchObject({ content: 'a.txt\n', isError: false })
  })

  it('starts over when the thread to resume is gone', () => {
    const h = harness({ sessionId: 'gone' })
    h.feed({ id: 1, result: {} })
    const resume = h.last('thread/resume') as Json
    h.feed({ id: resume.id, error: { message: 'no rollout found' } })
    expect(h.last('thread/start')).toBeDefined()
    expect(h.fatal).toEqual([])
  })

  it('streams text and draws commands with their output', () => {
    const h = harness()
    open(h)
    h.driver.prompt([{ type: 'text', text: 'go' }])
    h.feed(
      { method: 'turn/started', params: { turn: { id: 'turn-1' } } },
      { method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'Run' } },
      { method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'ning ls' } },
      {
        method: 'item/completed',
        params: { item: { type: 'agentMessage', id: 'm1', text: 'Running ls' } },
      },
      {
        method: 'item/started',
        params: { item: { type: 'commandExecution', id: 'c1', command: '/bin/zsh -lc ls' } },
      },
      {
        method: 'item/completed',
        params: {
          item: {
            type: 'commandExecution',
            id: 'c1',
            command: '/bin/zsh -lc ls',
            status: 'failed',
            aggregatedOutput: 'boom',
            exitCode: 2,
          },
        },
      },
      {
        method: 'thread/tokenUsage/updated',
        params: { tokenUsage: { last: { inputTokens: 21000 }, modelContextWindow: 475000 } },
      },
    )
    const state = h.feed({
      method: 'turn/completed',
      params: { turn: { id: 'turn-1', status: 'completed', durationMs: 900 } },
    })
    const assistant = state.items.filter((item) => item.kind === 'assistant')
    expect(assistant[0]).toMatchObject({ blocks: [{ type: 'text', text: 'Running ls' }] })
    expect(assistant[1]).toMatchObject({
      blocks: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }],
    })
    expect(state.toolResults['codex-tool-c1']).toMatchObject({ content: 'boom', isError: true })
    expect(state.contextTokens).toBe(21000)
    expect(state.contextWindow).toBe(475000)
    expect(state.busy).toBe(false)
  })

  it('turns approvals into permission prompts and answers them', () => {
    const h = harness()
    open(h)
    const state = h.feed({
      id: 77,
      method: 'item/commandExecution/requestApproval',
      params: { itemId: 'c2', command: "/bin/zsh -lc 'rm -rf build'", reason: 'clean' },
    })
    const request = state.pending[0]
    expect(request).toMatchObject({ toolName: 'Bash', input: { command: 'rm -rf build' } })
    expect(h.driver.ownsPermission(request.requestId)).toBe(true)
    h.driver.answerPermission(request.requestId, { behavior: 'deny', message: 'no' })
    expect(h.sent.at(-1)).toEqual({ jsonrpc: '2.0', id: 77, result: { decision: 'decline' } })
    expect(h.driver.ownsPermission(request.requestId)).toBe(false)
  })

  it('declines requests it cannot draw instead of hanging the turn', () => {
    const h = harness()
    open(h)
    h.feed({ id: 5, method: 'item/tool/requestUserInput', params: {} })
    expect(h.sent.at(-1)).toMatchObject({ id: 5, error: { code: -32601 } })
  })

  it('interrupts the running turn and compacts the thread', () => {
    const h = harness()
    open(h)
    h.driver.cancel()
    expect(h.last('turn/interrupt')).toBeUndefined()
    h.feed({ method: 'turn/started', params: { turn: { id: 'turn-2' } } })
    h.driver.cancel()
    expect(h.last('turn/interrupt')?.params).toEqual({ threadId: 'thread-1', turnId: 'turn-2' })
    h.driver.compact()
    expect(h.last('thread/compact/start')?.params).toEqual({ threadId: 'thread-1' })
  })

  it('offers the visible models with their effort levels', () => {
    const h = harness()
    h.feed({ id: 1, result: {} })
    const list = h.last('model/list') as Json
    const state = h.feed({
      id: list.id,
      result: {
        data: [
          {
            id: 'gpt-6.1-sol',
            displayName: 'GPT-6.1-Sol',
            hidden: false,
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'ultra' }],
          },
          { id: 'secret', displayName: 'Secret', hidden: true, supportedReasoningEfforts: [] },
        ],
      },
    })
    expect(state.models).toEqual([
      {
        value: 'gpt-6.1-sol',
        displayName: 'GPT-6.1-Sol',
        description: undefined,
        supportsAutoMode: false,
        effortLevels: ['low', 'ultra'],
      },
    ])
  })
})

describe('delegated tasks', () => {
  it('run in a thread of their own and resolve with the final answer', async () => {
    const h = harness()
    open(h)
    const outcome = h.driver.runTask([{ type: 'text', text: 'write the tests' }], 'write')
    const start = h.last('thread/start') as Json
    expect(start.params).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'on-request' })
    h.feed({ id: start.id, result: { thread: { id: 'task-thread' }, model: 'gpt-6.1-sol' } })
    expect(h.state().sessionId).toBe('task-thread')
    expect(h.last('turn/start')?.params).toMatchObject({
      threadId: 'task-thread',
      input: [{ type: 'text', text: 'write the tests', text_elements: [] }],
      sandboxPolicy: { type: 'workspaceWrite' },
    })
    h.feed(
      { method: 'turn/started', params: { turn: { id: 't1' } } },
      {
        method: 'item/completed',
        params: { item: { type: 'agentMessage', id: 'a', text: 'Working.', phase: 'commentary' } },
      },
      {
        method: 'item/completed',
        params: {
          item: { type: 'agentMessage', id: 'b', text: 'Added 3 tests.', phase: 'final_answer' },
        },
      },
      {
        method: 'item/completed',
        params: { item: { type: 'agentMessage', id: 'c', text: 'Bye.', phase: 'commentary' } },
      },
      { method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } },
    )
    await expect(outcome).resolves.toEqual({ ok: true, text: 'Added 3 tests.' })
  })

  it('read tasks stay read-only and an interrupted one fails', async () => {
    const h = harness()
    open(h)
    const outcome = h.driver.runTask([{ type: 'text', text: 'look' }], 'read')
    const start = h.last('thread/start') as Json
    expect(start.params).toMatchObject({ sandbox: 'read-only' })
    h.feed({ id: start.id, result: { thread: { id: 'r' } } })
    expect(h.last('turn/start')?.params).toMatchObject({ sandboxPolicy: { type: 'readOnly' } })
    h.feed({ method: 'turn/completed', params: { turn: { id: 't', status: 'interrupted' } } })
    await expect(outcome).resolves.toEqual({
      ok: false,
      text: 'Interrupted by the person in Athena.',
    })
  })

  it('takes one task at a time and ends it when the process goes away', async () => {
    const h = harness()
    open(h)
    const first = h.driver.runTask([{ type: 'text', text: 'a' }], 'read')
    await expect(h.driver.runTask([{ type: 'text', text: 'b' }], 'read')).resolves.toMatchObject({
      ok: false,
    })
    h.driver.abortTask('gone')
    await expect(first).resolves.toEqual({ ok: false, text: 'gone' })
  })
})

describe('turn tracking', () => {
  it('knows when no turn is open, so a stop can end what the chat shows', () => {
    const h = harness()
    open(h)
    expect(h.driver.isIdle()).toBe(true)
    h.driver.prompt([{ type: 'text', text: 'go' }])
    expect(h.driver.isIdle()).toBe(false)
    h.feed(
      { method: 'turn/started', params: { turn: { id: 't' } } },
      { method: 'turn/completed', params: { turn: { id: 't', status: 'completed' } } },
    )
    expect(h.driver.isIdle()).toBe(true)
  })

  it('ends a delegated task on screen when its thread cannot start', async () => {
    const h = harness()
    open(h)
    const outcome = h.driver.runTask([{ type: 'text', text: 'x' }], 'read')
    const start = h.last('thread/start') as Json
    const state = h.feed({ id: start.id, error: { message: 'no thread' } })
    await expect(outcome).resolves.toEqual({ ok: false, text: 'no thread' })
    expect(state.items.at(-1)).toMatchObject({ kind: 'result', isError: true })
    expect(h.driver.isIdle()).toBe(true)
  })
})

describe('MCP servers', () => {
  it('lists the thread servers, reloads them and starts a sign-in', async () => {
    const h = harness()
    open(h)
    const list = h.driver.mcp.list()
    const asked = h.last('mcpServerStatus/list') as Json
    expect(asked.params).toMatchObject({ threadId: 'thread-1', detail: 'toolsAndAuthOnly' })
    h.feed({
      id: asked.id,
      result: {
        data: [
          { name: 'screen', runtimeStatus: 'connected', authStatus: 'unsupported', tools: {} },
        ],
      },
    })
    await expect(list).resolves.toMatchObject([
      { name: 'screen', status: 'connected', scope: 'dynamic' },
    ])

    const login = h.driver.mcp.authenticate('mcpmarket')
    const loginAsked = h.last('mcpServer/oauth/login') as Json
    expect(loginAsked.params).toEqual({ name: 'mcpmarket', threadId: 'thread-1' })
    h.feed({ id: loginAsked.id, result: { authorizationUrl: 'https://auth/x' } })
    await expect(login).resolves.toEqual({ authUrl: 'https://auth/x', selfCompletes: true })

    h.feed({
      method: 'mcpServer/oauthLogin/completed',
      params: { name: 'mcpmarket', success: true },
    })
    expect(h.last('config/mcpServer/reload')).toBeDefined()
  })

  it('reports a refused request and ends waiting calls when the process goes away', async () => {
    const h = harness()
    open(h)
    const list = h.driver.mcp.list()
    const asked = h.last('mcpServerStatus/list') as Json
    h.feed({ id: asked.id, error: { message: 'nope' } })
    await expect(list).rejects.toThrow('nope')
    const pendingList = h.driver.mcp.list()
    h.driver.close('gone')
    await expect(pendingList).rejects.toThrow('gone')
  })
})

describe('codex helpers', () => {
  it('unwraps the login shell around a command', () => {
    expect(codexCommand('/bin/zsh -lc ls')).toBe('ls')
    expect(codexCommand("/bin/bash -lc 'git status --short'")).toBe('git status --short')
    expect(codexCommand('npm test')).toBe('npm test')
  })

  it('maps composer modes to sandbox policies', () => {
    expect(codexPolicy('bypassPermissions')).toMatchObject({
      sandbox: 'danger-full-access',
      approvalPolicy: 'never',
    })
    expect(codexPolicy(undefined).sandbox).toBe('workspace-write')
  })

  it('draws a new file as added lines and counts extra files', () => {
    expect(
      codexFileChange([
        { path: 'a.ts', kind: { type: 'add' }, diff: 'one\ntwo' },
        { path: 'b.ts', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-x\n+y' },
      ]),
    ).toEqual({ file_path: 'a.ts (+1)', diff: '+one\n+two\n@@\n@@ -1 +1 @@\n-x\n+y' })
  })

  it('sends pasted images as data URLs', () => {
    expect(
      codexInput([{ type: 'image', source: { media_type: 'image/png', data: 'AAA' } }]),
    ).toEqual([{ type: 'image', url: 'data:image/png;base64,AAA' }])
  })
})
