/**
 * MCP servers of a running chat, as the MCP panel draws them. The agent's reports carry each
 * server's full configuration, which can hold headers, environment values and tokens: only the
 * fields below are ever kept, so none of that reaches the store or the screen.
 */

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const str = (value: unknown): string => (typeof value === 'string' ? value : '')

export type McpServerStatus = 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled'

export type McpToolView = { name: string; readOnly: boolean; destructive: boolean }

export type McpServerView = {
  name: string
  status: McpServerStatus
  /** Where it is configured: user, project, local, dynamic (this session), claudeai, … */
  scope: string
  transport: string
  /** The host it talks to, or the program's name; never its arguments. */
  address: string
  version: string
  error: string
  tools: McpToolView[]
  canAuthenticate: boolean
  canSignOut: boolean
  canToggle: boolean
}

export type McpAuthStart = {
  authUrl: string | null
  /** The agent finishes by itself when the browser returns; else the person checks afterwards. */
  selfCompletes: boolean
}

/** What a chat can do with its MCP servers. */
export type McpControl = {
  list: () => Promise<McpServerView[]>
  reconnect: (name: string) => Promise<void>
  authenticate: (name: string) => Promise<McpAuthStart>
  setEnabled?: (name: string, enabled: boolean) => Promise<void>
  signOut?: (name: string) => Promise<void>
}

const STATUSES: readonly string[] = ['connected', 'failed', 'needs-auth', 'pending', 'disabled']

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

/** Claude Code's `mcp_status` reply. */
export function parseClaudeMcpStatus(payload: unknown): McpServerView[] {
  const list = isObject(payload) && Array.isArray(payload.mcpServers) ? payload.mcpServers : []
  return list.filter(isObject).flatMap((server): McpServerView[] => {
    const name = str(server.name)
    if (!name) return []
    const config = isObject(server.config) ? server.config : {}
    const transport = str(server.transport) || str(config.type) || 'stdio'
    const info = isObject(server.serverInfo) ? server.serverInfo : {}
    const http = transport === 'http' || transport === 'sse'
    return [
      {
        name,
        status: (STATUSES.includes(str(server.status))
          ? str(server.status)
          : 'failed') as McpServerStatus,
        scope: str(server.scope) || str(server.source) || 'other',
        transport,
        address:
          str(server.urlHost) ||
          hostOf(str(config.url)) ||
          (str(config.command) ? baseName(str(config.command)) : ''),
        version: str(info.version),
        error: str(server.error),
        tools: (Array.isArray(server.tools) ? server.tools : [])
          .filter(isObject)
          .map((tool) => {
            const annotations = isObject(tool.annotations) ? tool.annotations : {}
            return {
              name: str(tool.name),
              readOnly: annotations.readOnly === true,
              destructive: annotations.destructive === true,
            }
          })
          .filter((tool) => tool.name),
        canAuthenticate: http || transport === 'claudeai-proxy',
        canSignOut: http,
        canToggle: true,
      },
    ]
  })
}

/** The reply to `mcp_authenticate`. */
export function parseClaudeMcpAuth(payload: unknown): McpAuthStart {
  const reply = isObject(payload) ? payload : {}
  return { authUrl: str(reply.authUrl) || null, selfCompletes: reply.callbackExpected === true }
}

const CODEX_STATUS: Record<string, McpServerStatus> = {
  connected: 'connected',
  authenticationRequired: 'needs-auth',
  failed: 'failed',
  cancelled: 'failed',
  notStarted: 'pending',
  starting: 'pending',
  disabled: 'disabled',
}

/** Codex's `mcpServerStatus/list` reply. `sessionServers` are the ones Athena added to the thread. */
export function parseCodexMcpStatus(
  payload: unknown,
  sessionServers: readonly string[] = [],
): McpServerView[] {
  const list = isObject(payload) && Array.isArray(payload.data) ? payload.data : []
  return list.filter(isObject).flatMap((server): McpServerView[] => {
    const name = str(server.name)
    if (!name) return []
    const auth = str(server.authStatus)
    const tools = isObject(server.tools) ? Object.values(server.tools).filter(isObject) : []
    const error = str(server.toolsError)
    const runtime = str(server.runtimeStatus)
    const status: McpServerStatus =
      CODEX_STATUS[runtime] ??
      (auth === 'notLoggedIn'
        ? 'needs-auth'
        : error
          ? 'failed'
          : tools.length
            ? 'connected'
            : 'pending')
    const info = isObject(server.serverInfo) ? server.serverInfo : {}
    const origin = str(server.httpOrigin)
    return [
      {
        name,
        status,
        scope: sessionServers.includes(name) ? 'dynamic' : str(server.pluginId) ? 'plugin' : 'user',
        transport: origin ? 'http' : 'stdio',
        address: origin ? hostOf(origin) : '',
        version: str(info.version),
        error,
        tools: tools
          .map((tool) => {
            const annotations = isObject(tool.annotations) ? tool.annotations : {}
            return {
              name: str(tool.name),
              readOnly: annotations.readOnlyHint === true,
              destructive: annotations.destructiveHint === true,
            }
          })
          .filter((tool) => tool.name),
        canAuthenticate: auth === 'notLoggedIn' || auth === 'oAuth',
        canSignOut: false,
        canToggle: false,
      },
    ]
  })
}

const SCOPE_ORDER = ['user', 'project', 'local', 'dynamic', 'plugin', 'claudeai', 'enterprise']

export type McpServerGroup = { scope: string; servers: McpServerView[] }

/** Servers by where they are configured, in a fixed order, alphabetical inside each group. */
export function groupMcpServers(servers: readonly McpServerView[]): McpServerGroup[] {
  const groups = new Map<string, McpServerView[]>()
  for (const server of servers) {
    const scope = SCOPE_ORDER.includes(server.scope) ? server.scope : 'other'
    groups.set(scope, [...(groups.get(scope) ?? []), server])
  }
  return [...SCOPE_ORDER, 'other'].flatMap((scope) => {
    const list = groups.get(scope)
    if (!list) return []
    const sorted = [...list].sort((a, b) => a.name.localeCompare(b.name))
    return [{ scope, servers: sorted }]
  })
}

/** Connectors are named `claude.ai Canva`; their group already says where they come from. */
export function mcpDisplayName(name: string): string {
  return name.replace(/^claude\.ai /, '')
}

export function filterMcpServers(
  servers: readonly McpServerView[],
  query: string,
): McpServerView[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...servers]
  return servers.filter((server) =>
    [server.name, server.address].some((text) => text.toLowerCase().includes(needle)),
  )
}

/** Browsers only: an address the agent reported never opens anything else on this computer. */
export function isBrowserUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'https:' || protocol === 'http:'
  } catch {
    return false
  }
}
