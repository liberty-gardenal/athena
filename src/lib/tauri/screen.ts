import { invoke } from '@tauri-apps/api/core'

/** Screen capture for agents: the `athena-screen` MCP server (`src-tauri/src/screen.rs`). */

export type ScreenLaunch = { command: string; args: string[] }

export async function screenLaunch(): Promise<ScreenLaunch> {
  return invoke<ScreenLaunch>('screen_launch')
}

export async function screenMcpConfigPath(): Promise<string> {
  return invoke<string>('screen_mcp_config_path')
}
