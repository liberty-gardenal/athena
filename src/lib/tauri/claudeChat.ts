import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

export type ClaudeChatStartArgs = {
  id: string
  cwd: string
  sessionId?: string
  model?: string
  permissionMode?: string
  effort?: string
  extraArgs?: string[]
  /** `claude` by default; `antigravity` runs `agy` in stream-json mode, `grok` one turn per message. */
  agent?: 'claude' | 'antigravity' | 'grok' | 'kimi' | 'hermes' | 'codex'
  /** Hermes only: an SSH host from `~/.ssh/config` to run it on. */
  remoteHost?: string
  /** Hermes only: the profile (agent) to run; none is the main one. */
  hermesProfile?: string
  /** Hermes over SSH: the Second Brain port this Mac forwards to the server for the chat. */
  brainTunnelPort?: number
}

export type ClaudeChatStartResult = {
  generation: number
  resumed: boolean
  program: string
}

export type ClaudeChatExitPayload = {
  generation: number
  code: number | null
}

/** Error the backend returns when no Claude Code CLI is installed. */
export const CLAUDE_NOT_FOUND = 'CLAUDE_NOT_FOUND'
export const AGY_NOT_FOUND = 'AGY_NOT_FOUND'
export const GROK_NOT_FOUND = 'GROK_NOT_FOUND'
export const KIMI_NOT_FOUND = 'KIMI_NOT_FOUND'
export const HERMES_NOT_FOUND = 'HERMES_NOT_FOUND'
export const CODEX_NOT_FOUND = 'CODEX_NOT_FOUND'

export type HermesSetupInfo = {
  localInstalled: boolean
  /** Host names from ~/.ssh/config. */
  sshHosts: string[]
}

export function hermesSetupInfo(): Promise<HermesSetupInfo> {
  return invoke('hermes_setup_info')
}

/** The home folder on an SSH host, where a remote Hermes chat works. */
export function hermesRemoteHome(host: string): Promise<string> {
  return invoke('hermes_remote_home', { host })
}

export function claudeChatStart(args: ClaudeChatStartArgs): Promise<ClaudeChatStartResult> {
  return invoke('claude_chat_start', { args })
}

export function claudeChatSend(id: string, message: unknown): Promise<void> {
  return invoke('claude_chat_send', { id, message })
}

export function claudeChatStop(id: string): Promise<void> {
  return invoke('claude_chat_stop', { id })
}

export function claudeChatRunning(id: string): Promise<number | null> {
  return invoke('claude_chat_running', { id })
}

export function claudeChatHistory(cwd: string, sessionId: string): Promise<unknown[]> {
  return invoke('claude_chat_history', { cwd, sessionId })
}

/** Each payload is one raw stream-json line from Claude. */
export function listenClaudeChatEvents(
  id: string,
  handler: (line: string) => void,
): Promise<UnlistenFn> {
  return listen<string>(`claude-chat://event/${id}`, (event) => handler(event.payload))
}

export function listenClaudeChatLog(
  id: string,
  handler: (line: string) => void,
): Promise<UnlistenFn> {
  return listen<string>(`claude-chat://log/${id}`, (event) => handler(event.payload))
}

export function listenClaudeChatExit(
  id: string,
  handler: (payload: ClaudeChatExitPayload) => void,
): Promise<UnlistenFn> {
  return listen<ClaudeChatExitPayload>(`claude-chat://exit/${id}`, (event) =>
    handler(event.payload),
  )
}
