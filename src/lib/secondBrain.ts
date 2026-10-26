import { useProjectsStore } from '../stores/projectsStore'
import {
  brainCodexConfigWrite,
  brainHttpStart,
  brainDefaultVault,
  brainLaunch,
  brainMcpConfigPath,
  brainOpenCodeConfigWrite,
} from './tauri'

/** The vault Obsidian has open, asked once: it only changes when the person moves the vault. */
let detectedVault: Promise<string | null> | null = null

export function resetSecondBrainForTests(): void {
  detectedVault = null
}

/** The vault the Second Brain reads, or null when the feature is off or no vault exists. */
export async function secondBrainVault(): Promise<string | null> {
  const { enabledFeatures, secondBrainVault: chosen } = useProjectsStore.getState().preferences
  if (!enabledFeatures.secondBrain) return null
  if (chosen?.trim()) return chosen.trim()
  detectedVault ??= brainDefaultVault().catch(() => null)
  return detectedVault
}

/** The `--mcp-config` file for a Claude launch (terminal or chat) in `cwd`. */
export async function secondBrainClaudeConfig(cwd?: string | null): Promise<string | undefined> {
  const vault = await secondBrainVault()
  if (!vault) return undefined
  return brainMcpConfigPath(vault, cwd).catch(() => undefined)
}

/** Extra Claude arguments for a chat, without repeating a config the caller already passes. */
export async function secondBrainClaudeArgs(
  cwd: string | null | undefined,
  existing: readonly string[] = [],
): Promise<string[]> {
  const path = await secondBrainClaudeConfig(cwd)
  if (!path || existing.includes(path)) return []
  return ['--mcp-config', path]
}

export type AcpMcpServer =
  | { name: string; command: string; args: string[]; env: { name: string; value: string }[] }
  | { type: 'http'; name: string; url: string; headers: { name: string; value: string }[] }

/**
 * The Second Brain for a Hermes on a server: a loopback endpoint on this Mac that the chat's SSH
 * connection forwards to the same port there. The vault never leaves the Mac, and the link only
 * lives while the chat runs. Null when the feature is off or the endpoint cannot start.
 */
export async function secondBrainTunnel(): Promise<{
  port: number
  server: AcpMcpServer
} | null> {
  const vault = await secondBrainVault()
  if (!vault) return null
  const endpoint = await brainHttpStart(vault).catch(() => null)
  if (!endpoint) return null
  return {
    port: endpoint.port,
    server: {
      type: 'http',
      name: 'brain',
      url: `http://127.0.0.1:${endpoint.port}/mcp`,
      headers: [{ name: 'Authorization', value: `Bearer ${endpoint.token}` }],
    },
  }
}

/** The stdio server an ACP agent (Hermes on this Mac, Kimi) starts for its session. */
export async function secondBrainAcpServers(cwd: string): Promise<AcpMcpServer[]> {
  const vault = await secondBrainVault()
  if (!vault) return []
  const spec = await brainLaunch(vault, cwd).catch(() => undefined)
  return spec ? [{ name: 'brain', command: spec.command, args: spec.args, env: [] }] : []
}

/** Writes the server into the repository config Codex or OpenCode reads at launch. */
export async function secondBrainRepoConfigWrite(
  command: 'codex' | 'opencode',
  cwd: string,
): Promise<void> {
  const vault = await secondBrainVault()
  if (!vault) return
  if (command === 'opencode') await brainOpenCodeConfigWrite(vault, cwd).catch(() => undefined)
  else await brainCodexConfigWrite(vault, cwd).catch(() => undefined)
}

/** Shell-quotes for the copyable `claude mcp add` line. */
function quote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

/** One line that gives Claude Code the Second Brain in any terminal, Athena open or not. */
export function claudeMcpAddLine(spec: { command: string; args: string[] }): string {
  return ['claude mcp add --scope user brain --', spec.command, ...spec.args]
    .map((part, i) => (i === 0 ? part : quote(part)))
    .join(' ')
}
