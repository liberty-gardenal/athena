import { invoke } from '@tauri-apps/api/core'

/** Second Brain: the index over the user's markdown vault (`src-tauri/src/brain.rs`). */

export type BrainStats = {
  notes: number
  chunks: number
  indexBytes: number
  lastScanMs: number | null
  tokensServed: number
  tokensWholeFile: number
  savingsPct: number
  callsByTool: Record<string, number>
  vault: string
  db: string
}

export type BrainScanReport = {
  added: number
  updated: number
  removed: number
  evicted: number
  notes: number
  chunks: number
  millis: number
}

export type BrainSearchHit = {
  path: string
  title: string
  heading: string
  lines: [number, number]
  score: number
  snippet: string
  tokens: number
}

export type BrainSearchResult = { results: BrainSearchHit[]; total: number }

export type BrainOutlineItem = { level: number; heading: string; lines: [number, number] }

export type BrainNoteInfo = {
  path: string
  title: string
  frontmatter: Record<string, unknown>
  outline: BrainOutlineItem[]
  backlinks: string[]
  linksOut: string[]
  size: number
  mtimeMs: number
  tokens: number
}

export type BrainGraphNode = {
  id: string
  label: string
  kind?: string | null
  group?: string | null
  backlinks: number
}

export type BrainGraphEdge = { id: string; source: string; target: string; label?: string | null }

export type BrainGraphData = {
  nodes: BrainGraphNode[]
  edges: BrainGraphEdge[]
  nodeCount: number
  edgeCount: number
  truncated: boolean
}

export type BrainLaunch = { command: string; args: string[] }

export const BRAIN_CHANGED_EVENT = 'brain://changed'

export async function brainDefaultVault(): Promise<string | null> {
  return invoke<string | null>('brain_default_vault')
}

export async function brainBinary(): Promise<{ path: string | null }> {
  return invoke<{ path: string | null }>('brain_binary')
}

export async function brainOpen(vault: string): Promise<BrainStats> {
  return invoke<BrainStats>('brain_open', { vault })
}

export async function brainClose(): Promise<void> {
  await invoke('brain_close')
}

export async function brainStats(): Promise<BrainStats> {
  return invoke<BrainStats>('brain_stats')
}

export async function brainReindex(full = false): Promise<BrainScanReport> {
  return invoke<BrainScanReport>('brain_reindex', { full })
}

export async function brainSearch(query: {
  query: string
  limit?: number
  folder?: string
}): Promise<BrainSearchResult> {
  return invoke<BrainSearchResult>('brain_search', { query })
}

export async function brainNoteInfo(path: string): Promise<BrainNoteInfo> {
  return invoke<BrainNoteInfo>('brain_note_info', { path })
}

export async function brainGraph(query: {
  center?: string
  depth?: number
  folder?: string
  limit?: number
}): Promise<BrainGraphData> {
  return invoke<BrainGraphData>('brain_graph', { query })
}

export async function brainLaunch(vault: string, cwd?: string | null): Promise<BrainLaunch> {
  return invoke<BrainLaunch>('brain_launch', { vault, cwd: cwd ?? null })
}

export async function brainMcpConfigPath(vault: string, cwd?: string | null): Promise<string> {
  return invoke<string>('brain_mcp_config_path', { vault, cwd: cwd ?? null })
}

export async function brainCodexConfigWrite(vault: string, cwd: string): Promise<void> {
  await invoke('brain_codex_config_write', { vault, cwd })
}

export async function brainOpenCodeConfigWrite(vault: string, cwd: string): Promise<void> {
  await invoke('brain_opencode_config_write', { vault, cwd })
}

export async function brainRead(query: {
  path: string
  heading?: string
  fromLine?: number
  toLine?: number
  whole?: boolean
}): Promise<{
  path: string
  heading: string | null
  lines: [number, number]
  text: string
  tokens: number
  noteTokens: number
}> {
  return invoke('brain_read', { query })
}

export async function brainOpenInObsidian(path: string): Promise<void> {
  await invoke('brain_open_in_obsidian', { path })
}

export async function brainWriteNote(path: string, content: string): Promise<void> {
  await invoke('brain_write_note', { path, content })
}

export type BrainEndpoint = { port: number; token: string }

/** The loopback MCP endpoint a Hermes on a server reaches through its chat's SSH tunnel. */
export async function brainHttpStart(vault: string): Promise<BrainEndpoint> {
  return invoke<BrainEndpoint>('brain_http_start', { vault })
}
