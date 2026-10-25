import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

export type AuthAgent = 'codex' | 'kimi' | 'grok' | 'antigravity'

export type AgentAuthStatus = {
  agent: AuthAgent
  installed: boolean
  /** False when the CLI is installed but the system refuses to run it. */
  runnable: boolean
  loggedIn: boolean | null
  /** Credentials exist but the provider rejects them. */
  expired: boolean
  canLogin: boolean
  canLogout: boolean
}

export function agentAuthStatus(agents: AuthAgent[]): Promise<AgentAuthStatus[]> {
  return invoke('agent_auth_status', { agents })
}

/** Resolves when the sign-in finishes; true when it succeeded. */
export function agentAuthLogin(agent: AuthAgent, region?: string): Promise<boolean> {
  return invoke('agent_auth_login', { agent, region })
}

export function agentAuthCancel(agent: AuthAgent): Promise<void> {
  return invoke('agent_auth_cancel', { agent })
}

export function agentAuthLogout(agent: AuthAgent): Promise<boolean> {
  return invoke('agent_auth_logout', { agent })
}

export function listenAgentAuth(
  agent: AuthAgent,
  handler: (line: string) => void,
): Promise<UnlistenFn> {
  return listen<string>(`agent-auth://${agent}`, (event) => handler(event.payload))
}
