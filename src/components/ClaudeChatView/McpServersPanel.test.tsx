import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ openInBrowser: vi.fn(() => Promise.resolve()) }))
vi.mock('../../lib/tauri', async (original) => ({
  ...(await original<typeof import('../../lib/tauri')>()),
  openInBrowser: tauri.openInBrowser,
}))

import type { McpControl, McpServerView } from '../../lib/claudeChat/mcpServers'
import { useClaudeChatStore } from '../../stores/claudeChatStore'
import { McpServersPanel } from './McpServersPanel'

const server = (over: Partial<McpServerView>): McpServerView => ({
  name: 'x',
  status: 'connected',
  scope: 'user',
  transport: 'stdio',
  address: '',
  version: '',
  error: '',
  tools: [],
  canAuthenticate: false,
  canSignOut: false,
  canToggle: true,
  ...over,
})

let servers: McpServerView[]
let control: { [K in keyof Required<McpControl>]: ReturnType<typeof vi.fn> }

beforeEach(() => {
  servers = [
    server({
      name: 'brain',
      version: '1.7.0',
      tools: [{ name: 'brain_search', readOnly: true, destructive: false }],
    }),
    server({
      name: 'vercel',
      status: 'needs-auth',
      transport: 'http',
      address: 'mcp.vercel.com',
      canAuthenticate: true,
      canSignOut: true,
    }),
    server({
      name: 'claude.ai Canva',
      status: 'needs-auth',
      scope: 'claudeai',
      transport: 'claudeai-proxy',
      canAuthenticate: true,
    }),
    server({ name: 'broken', status: 'failed', error: 'ENOENT', scope: 'dynamic' }),
  ]
  control = {
    list: vi.fn(() => Promise.resolve(servers)),
    reconnect: vi.fn(() => Promise.resolve()),
    authenticate: vi.fn(() =>
      Promise.resolve({ authUrl: 'https://auth.example/start', selfCompletes: true }),
    ),
    setEnabled: vi.fn(() => Promise.resolve()),
    signOut: vi.fn(() => Promise.resolve()),
  }
  useClaudeChatStore.setState({ mcpControl: () => control as unknown as McpControl })
  tauri.openInBrowser.mockClear()
})

afterEach(cleanup)

const open = async (name: string) => {
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(name) }))
}

describe('MCP servers panel', () => {
  it('lists the servers by group with their state, and filters', async () => {
    render(<McpServersPanel tabId="t" onClose={() => undefined} />)
    expect(await screen.findByText('brain')).toBeTruthy()
    expect(screen.getByText('User (2)')).toBeTruthy()
    expect(screen.getByText('This session (1)')).toBeTruthy()
    expect(screen.getByText('claude.ai (1)')).toBeTruthy()
    expect(screen.getByText('Canva')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'vercel.com' } })
    expect(screen.queryByText('brain')).toBeNull()
    expect(screen.getByText('vercel')).toBeTruthy()
  })

  it('signs in through the browser and follows the server until it connects', async () => {
    render(<McpServersPanel tabId="t" onClose={() => undefined} />)
    await open('vercel')
    fireEvent.click(screen.getByRole('button', { name: 'Authenticate' }))
    await waitFor(() =>
      expect(tauri.openInBrowser).toHaveBeenCalledWith('https://auth.example/start'),
    )
    expect(control.authenticate).toHaveBeenCalledWith('vercel')
    expect(await screen.findByRole('status')).toBeTruthy()
  })

  it('refuses a sign-in address that is not a web page', async () => {
    control.authenticate = vi.fn(() =>
      Promise.resolve({ authUrl: 'file:///etc/passwd', selfCompletes: true }),
    )
    render(<McpServersPanel tabId="t" onClose={() => undefined} />)
    await open('vercel')
    fireEvent.click(screen.getByRole('button', { name: 'Authenticate' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(tauri.openInBrowser).not.toHaveBeenCalled()
  })

  it('turns a server off and on, and checks its connection', async () => {
    render(<McpServersPanel tabId="t" onClose={() => undefined} />)
    await open('brain')
    expect(screen.getByText('brain_search')).toBeTruthy()
    expect(screen.getByText('1.7.0')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }))
    await waitFor(() => expect(control.reconnect).toHaveBeenCalledWith('brain'))
    await screen.findByRole('button', { name: 'Disable' })
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Disable' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }))
    await waitFor(() => expect(control.setEnabled).toHaveBeenCalledWith('brain', false))
  })

  it('asks twice before signing out', async () => {
    servers[1] = { ...servers[1], status: 'connected' }
    render(<McpServersPanel tabId="t" onClose={() => undefined} />)
    await open('vercel')
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(control.signOut).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Click again to sign out' }))
    await waitFor(() => expect(control.signOut).toHaveBeenCalledWith('vercel'))
  })

  it('shows what failed, and Escape goes back and then closes', async () => {
    const onClose = vi.fn()
    render(<McpServersPanel tabId="t" onClose={onClose} />)
    await open('broken')
    expect(screen.getByText('ENOENT')).toBeTruthy()
    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' })
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(await screen.findByRole('textbox')).toBeTruthy()
    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' })
    })
    expect(onClose).toHaveBeenCalled()
  })

  it('says so when the chat is not running', async () => {
    useClaudeChatStore.setState({ mcpControl: () => null })
    render(<McpServersPanel tabId="t" onClose={() => undefined} />)
    expect(await screen.findByRole('alert')).toBeTruthy()
  })
})
