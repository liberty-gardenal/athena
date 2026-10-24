import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

export type ClaudeChatStartArgs = {
  id: string
  cwd: string
  sessionId?: string
  model?: string
  permissionMode?: string
  extraArgs?: string[]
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
