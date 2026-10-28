import { useProjectsStore } from '../stores/projectsStore'
import type { AcpMcpServer } from './secondBrain'
import { screenLaunch, screenMcpConfigPath } from './tauri'

/** Whether agents get the `screen_*` tools (Preferences → Features → Screen capture). */
function enabled(): boolean {
  return useProjectsStore.getState().preferences.enabledFeatures.screenCapture
}

/** The `--mcp-config` file for a Claude launch, or undefined when the feature is off. */
export async function screenClaudeConfig(): Promise<string | undefined> {
  if (!enabled()) return undefined
  return screenMcpConfigPath().catch(() => undefined)
}

/** Extra Claude arguments for a chat, without repeating a config the caller already passes. */
export async function screenClaudeArgs(existing: readonly string[] = []): Promise<string[]> {
  const path = await screenClaudeConfig()
  if (!path || existing.includes(path)) return []
  return ['--mcp-config', path]
}

/** The stdio server an ACP agent (Hermes on this Mac, Kimi) starts for its session. */
export async function screenAcpServers(): Promise<AcpMcpServer[]> {
  if (!enabled()) return []
  const spec = await screenLaunch().catch(() => undefined)
  return spec ? [{ name: 'screen', command: spec.command, args: spec.args, env: [] }] : []
}
