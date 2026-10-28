import { useProjectsStore } from '../stores/projectsStore'
import { cousinsAvailable, cousinsMcpConfigPath } from './tauri'

/**
 * Cousin agents: other coding CLIs connected to one Claude chat, which hands them well-scoped
 * tasks through the `athena-cousins` MCP server so the work runs on their plans.
 */

export const COUSIN_IDS = ['codex', 'kimi', 'antigravity'] as const
export type CousinId = (typeof COUSIN_IDS)[number]

export const COUSIN_NAMES: Record<CousinId, string> = {
  codex: 'Codex',
  kimi: 'Kimi',
  antigravity: 'Antigravity',
}

/** The MCP tool a cousin task arrives as in the chat. */
export const COUSIN_TOOL = 'mcp__cousins__cousin_run'

export function isCousinId(value: string): value is CousinId {
  return (COUSIN_IDS as readonly string[]).includes(value)
}

let installed: Promise<CousinId[]> | null = null

/** The cousins installed on this computer, asked once per app run. */
export function installedCousins(): Promise<CousinId[]> {
  installed ??= cousinsAvailable()
    .then((list) => list.map((cousin) => cousin.id).filter(isCousinId))
    .catch(() => [])
  return installed
}

export function resetCousinsForTests(): void {
  installed = null
}

/** Extra Claude arguments for a chat with cousins connected; none when the feature is off. */
export async function cousinsClaudeArgs(
  cousins: readonly string[] | undefined,
  existing: readonly string[] = [],
  /** The Claude chat's tab: a Codex task then runs in the Codex chat linked to it, when open. */
  chatId?: string,
): Promise<string[]> {
  if (!cousins?.length) return []
  if (!useProjectsStore.getState().preferences.enabledFeatures.cousins) return []
  const path = await cousinsMcpConfigPath([...cousins], chatId).catch(() => null)
  if (!path || existing.includes(path)) return []
  return ['--mcp-config', path]
}
