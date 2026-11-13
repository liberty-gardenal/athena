import { describe, expect, it } from 'vitest'

import {
  filterMcpServers,
  groupMcpServers,
  isBrowserUrl,
  mcpDisplayName,
  parseClaudeMcpAuth,
  parseClaudeMcpStatus,
  parseCodexMcpStatus,
} from './mcpServers'

const claudeReply = {
  mcpServers: [
    {
      name: 'brain',
      status: 'connected',
      serverInfo: { name: 'athena-brain', version: '1.7.0' },
      config: {
        type: 'stdio',
        command: '/Applications/Athena.app/Contents/MacOS/athena-brain',
        args: ['serve', '--vault', '/secret/vault'],
        env: { API_KEY: 'super-secret' },
      },
      transport: 'stdio',
      scope: 'user',
      tools: [
        { name: 'brain_search', annotations: { readOnly: true } },
        { name: 'brain_wipe', annotations: { destructive: true } },
      ],
    },
    {
      name: 'vercel',
      status: 'needs-auth',
      config: {
        type: 'http',
        url: 'https://mcp.vercel.com/x?key=abc',
        headers: { Authorization: 'Bearer token-123' },
      },
      transport: 'http',
      urlHost: 'mcp.vercel.com',
      scope: 'user',
    },
    {
      name: 'claude.ai Canva',
      status: 'needs-auth',
      config: { type: 'claudeai-proxy', url: 'https://mcp.canva.com/mcp', id: 'mcpsrv_1' },
      transport: 'claudeai-proxy',
      scope: 'claudeai',
    },
    { name: 'broken', status: 'weird', error: 'ENOENT', transport: 'stdio', scope: 'dynamic' },
  ],
}

describe('Claude MCP status', () => {
  const servers = parseClaudeMcpStatus(claudeReply)

  it('keeps no credentials, arguments or environment values', () => {
    const text = JSON.stringify(servers)
    for (const secret of ['super-secret', 'Bearer', 'token-123', 'key=abc', '/secret/vault']) {
      expect(text).not.toContain(secret)
    }
    expect(servers[0].address).toBe('athena-brain')
    expect(servers[1].address).toBe('mcp.vercel.com')
    expect(servers[2].address).toBe('mcp.canva.com')
  })

  it('says what each server can do', () => {
    const [brain, vercel, canva, broken] = servers
    expect(brain).toMatchObject({
      canAuthenticate: false,
      canSignOut: false,
      canToggle: true,
      version: '1.7.0',
    })
    expect(brain.tools).toEqual([
      { name: 'brain_search', readOnly: true, destructive: false },
      { name: 'brain_wipe', readOnly: false, destructive: true },
    ])
    expect(vercel).toMatchObject({ canAuthenticate: true, canSignOut: true })
    expect(canva).toMatchObject({ canAuthenticate: true, canSignOut: false })
    // An unknown state is not shown as healthy.
    expect(broken).toMatchObject({ status: 'failed', error: 'ENOENT' })
  })

  it('reads the sign-in reply', () => {
    expect(parseClaudeMcpAuth({ authUrl: 'https://a', callbackExpected: true })).toEqual({
      authUrl: 'https://a',
      selfCompletes: true,
    })
    expect(parseClaudeMcpAuth({ authUrl: 'https://claude.ai/x', callbackExpected: false })).toEqual(
      {
        authUrl: 'https://claude.ai/x',
        selfCompletes: false,
      },
    )
    expect(parseClaudeMcpAuth({ requiresUserAction: false }).authUrl).toBeNull()
  })

  it('groups by where they are configured and filters', () => {
    const groups = groupMcpServers(servers)
    expect(groups.map((group) => group.scope)).toEqual(['user', 'dynamic', 'claudeai'])
    expect(groups[0].servers.map((server) => server.name)).toEqual(['brain', 'vercel'])
    expect(filterMcpServers(servers, 'VERCEL.com').map((s) => s.name)).toEqual(['vercel'])
    expect(filterMcpServers(servers, '  ')).toHaveLength(4)
    expect(mcpDisplayName('claude.ai Canva')).toBe('Canva')
  })
})

describe('Codex MCP status', () => {
  it('maps runtime and sign-in states and marks the servers Athena added', () => {
    const servers = parseCodexMcpStatus(
      {
        data: [
          {
            name: 'screen',
            runtimeStatus: 'connected',
            authStatus: 'unsupported',
            tools: { screen_list: { name: 'screen_list', annotations: { readOnlyHint: true } } },
          },
          {
            name: 'mcpmarket',
            runtimeStatus: 'authenticationRequired',
            authStatus: 'notLoggedIn',
            httpOrigin: 'https://link.mcpmarket.com',
            tools: {},
          },
          { name: 'idle', runtimeStatus: null, authStatus: 'notLoggedIn', tools: {} },
          {
            name: 'bad',
            runtimeStatus: null,
            authStatus: 'unknown',
            toolsError: 'boom',
            tools: {},
          },
        ],
      },
      ['screen'],
    )
    expect(servers.map((server) => server.status)).toEqual([
      'connected',
      'needs-auth',
      'needs-auth',
      'failed',
    ])
    expect(servers[0]).toMatchObject({ scope: 'dynamic', canAuthenticate: false, canToggle: false })
    expect(servers[0].tools).toEqual([{ name: 'screen_list', readOnly: true, destructive: false }])
    expect(servers[1]).toMatchObject({
      scope: 'user',
      address: 'link.mcpmarket.com',
      canAuthenticate: true,
    })
  })
})

describe('sign-in addresses', () => {
  it('opens only web pages', () => {
    expect(isBrowserUrl('https://claude.ai/x')).toBe(true)
    expect(isBrowserUrl('http://localhost:3000/cb')).toBe(true)
    expect(isBrowserUrl('file:///etc/passwd')).toBe(false)
    expect(isBrowserUrl('javascript:alert(1)')).toBe(false)
    expect(isBrowserUrl('not a url')).toBe(false)
  })
})
