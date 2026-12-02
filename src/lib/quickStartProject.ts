import type { AgentType } from './types'

/** The agents a quick-started project may open on, best first. */
export const QUICK_START_AGENTS = [
  'claude',
  'codex',
  'antigravity',
  'kimi',
] as const satisfies readonly AgentType[]

/** A project name from its folder: the last path segment, on Windows, POSIX and WSL paths. */
export function folderProjectName(directory: string): string {
  const parts = directory.split(/[\\/]+/).filter(Boolean)
  const last = parts[parts.length - 1] ?? ''
  // A bare drive (`C:`) is not a name.
  return /^[a-zA-Z]:$/.test(last) || !last ? 'Project' : last
}
