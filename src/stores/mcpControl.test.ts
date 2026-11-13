import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  sent: [] as Record<string, unknown>[],
  onLine: null as null | ((line: string) => void),
  onExit: null as null | ((payload: { generation: number; code: number | null }) => void),
}))

vi.mock('../lib/tauri/claudeChat', async (original) => ({
  ...(await original<typeof import('../lib/tauri/claudeChat')>()),
  claudeChatStart: vi.fn(() => Promise.resolve({ generation: 1 })),
  claudeChatRunning: vi.fn(() => Promise.resolve(1)),
  claudeChatStop: vi.fn(() => Promise.resolve()),
  claudeChatSend: vi.fn((_id: string, message: Record<string, unknown>) => {
    tauri.sent.push(message)
    return Promise.resolve()
  }),
  listenClaudeChatEvents: vi.fn((_id: string, handler: (line: string) => void) => {
    tauri.onLine = handler
    return Promise.resolve(() => undefined)
  }),
  listenClaudeChatLog: vi.fn(() => Promise.resolve(() => undefined)),
  listenClaudeChatExit: vi.fn(
    (_id: string, handler: (payload: { generation: number; code: number | null }) => void) => {
      tauri.onExit = handler
      return Promise.resolve(() => undefined)
    },
  ),
}))

import { useClaudeChatStore } from './claudeChatStore'

const reply = (requestId: string, body: Record<string, unknown>) =>
  tauri.onLine?.(
    JSON.stringify({ type: 'control_response', response: { request_id: requestId, ...body } }),
  )

const lastRequest = () => {
  const message = tauri.sent.at(-1) as { request_id: string; request: Record<string, unknown> }
  return message
}

async function started(tabId: string) {
  await useClaudeChatStore.getState().ensure(tabId, { cwd: '/repo', agent: 'claude' })
  const control = useClaudeChatStore.getState().mcpControl(tabId)
  if (!control) throw new Error('no control')
  return control
}

describe('MCP control of a Claude chat', () => {
  beforeEach(() => {
    tauri.sent = []
  })

  it('answers the caller, keeps secrets out and updates the list the chat shows', async () => {
    const control = await started('mcp-1')
    const list = control.list()
    await vi.waitFor(() => expect(tauri.sent.length).toBeGreaterThan(0))
    const request = lastRequest()
    expect(request.request).toEqual({ subtype: 'mcp_status' })
    reply(request.request_id, {
      subtype: 'success',
      response: {
        mcpServers: [
          {
            name: 'vercel',
            status: 'needs-auth',
            transport: 'http',
            scope: 'user',
            config: {
              type: 'http',
              url: 'https://a/b',
              headers: { Authorization: 'Bearer s3cret' },
            },
          },
        ],
      },
    })
    await expect(list).resolves.toMatchObject([{ name: 'vercel', status: 'needs-auth' }])
    const chat = useClaudeChatStore.getState().chats['mcp-1']
    expect(chat.mcpServers).toEqual([{ name: 'vercel', status: 'needs-auth' }])
    expect(JSON.stringify(chat)).not.toContain('s3cret')
  })

  it('sends each action and reports a refusal to the caller, not as a chat notice', async () => {
    const control = await started('mcp-2')
    const before = useClaudeChatStore.getState().chats['mcp-2'].items.length

    const toggle = control.setEnabled?.('brain', false)
    expect(lastRequest().request).toEqual({
      subtype: 'mcp_toggle',
      serverName: 'brain',
      enabled: false,
    })
    reply(lastRequest().request_id, { subtype: 'success' })
    await toggle

    const reconnect = control.reconnect('broken')
    expect(lastRequest().request).toEqual({ subtype: 'mcp_reconnect', serverName: 'broken' })
    reply(lastRequest().request_id, { subtype: 'error', error: 'ENOENT' })
    await expect(reconnect).rejects.toThrow('ENOENT')

    const auth = control.authenticate('vercel')
    expect(lastRequest().request).toEqual({ subtype: 'mcp_authenticate', serverName: 'vercel' })
    reply(lastRequest().request_id, {
      subtype: 'success',
      response: { authUrl: 'https://auth', callbackExpected: true },
    })
    await expect(auth).resolves.toEqual({ authUrl: 'https://auth', selfCompletes: true })

    const out = control.signOut?.('vercel')
    expect(lastRequest().request).toEqual({ subtype: 'mcp_clear_auth', serverName: 'vercel' })
    reply(lastRequest().request_id, { subtype: 'success' })
    await out

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(useClaudeChatStore.getState().chats['mcp-2'].items.length).toBe(before)
  })

  it('fails what is waiting when the process ends', async () => {
    const control = await started('mcp-3')
    const list = control.list()
    tauri.onExit?.({ generation: 1, code: 1 })
    await expect(list).rejects.toThrow('The chat stopped.')
  })

  it('refuses at once when the chat is not running', async () => {
    const control = await started('mcp-4')
    await useClaudeChatStore.getState().stop('mcp-4')
    await expect(control.list()).rejects.toThrow('The chat is not running.')
  })
})
