import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

/** Cousin agents a Claude chat can hand tasks to (`src-tauri/src/cousins.rs`). */

export type CousinInfo = { id: string; path: string }

export async function cousinsAvailable(): Promise<CousinInfo[]> {
  return invoke<CousinInfo[]>('cousins_available')
}

/** The `--mcp-config` file for these cousins, or null when none of them is installed. */
export async function cousinsMcpConfigPath(
  cousins: string[],
  chatId?: string,
): Promise<string | null> {
  return invoke<string | null>('cousins_mcp_config_path', { cousins, chatId: chatId ?? null })
}

/** A cousin task the athena-cousins server hands to a Codex chat open in Athena. */
export type CousinBridgeRun = {
  id: string
  chatId: string
  agent: string
  mode: 'read' | 'write'
  task: string
}

export type CousinBridgeReply =
  { status: 'accepted' } | { status: 'unavailable' } | { status: 'done'; ok: boolean; text: string }

export function listenCousinBridge(handler: (run: CousinBridgeRun) => void): Promise<UnlistenFn> {
  return listen<CousinBridgeRun>('cousin-bridge://run', (event) => handler(event.payload))
}

export async function cousinBridgeReply(id: string, result: CousinBridgeReply): Promise<void> {
  await invoke('cousin_bridge_reply', { id, result })
}
