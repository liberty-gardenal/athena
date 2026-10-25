/**
 * The `projects` and `sessions` sync documents: what each device contributes and how two
 * devices' copies merge. Pure, so the merge rules can be tested without a server.
 */

export const CLOUD_DOCUMENT_FORMAT = 1
const SUMMARY_CHARS = 200
const SESSION_LIMIT = 1000

export type CloudProjectEntry = {
  /** Normalised repo URL when the folder has an `origin`, otherwise `local:<device>:<id>`. */
  key: string
  name: string
  repoUrl: string | null
  folderName: string
  color?: string
  device: string
  deviceLabel: string
  updatedAt: number
}

export type CloudSessionEntry = {
  id: string
  agent: 'claude'
  projectKey: string
  projectName: string
  title: string
  /** First prompt, shortened and with secret-looking tokens masked. */
  summary: string
  messageCount: number
  modifiedAt: number
  device: string
  deviceLabel: string
}

export type CloudProjectsPayload = { format: number; projects: CloudProjectEntry[] }
export type CloudSessionsPayload = { format: number; sessions: CloudSessionEntry[] }

/** `git@github.com:a/b.git`, `https://github.com/a/b` and `https://github.com/A/b.git/` match. */
export function normalizeRepoUrl(url: string | null | undefined): string | null {
  if (!url) return null
  let value = url.trim()
  const scp = /^[\w.-]+@([^:/]+):(.+)$/.exec(value)
  if (scp) value = `${scp[1]}/${scp[2]}`
  value = value.replace(/^[a-z+]+:\/\//i, '').replace(/^[^@/]+@/, '')
  value = value.replace(/\/+$/, '').replace(/\.git$/i, '')
  return value ? value.toLowerCase() : null
}

export function projectKey(repoUrl: string | null, device: string, projectId: string): string {
  return normalizeRepoUrl(repoUrl) ?? `local:${device}:${projectId}`
}

const SECRET_PATTERNS: RegExp[] = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\b[A-Fa-f0-9]{32,}\b/g,
  /\b[A-Za-z0-9+_-]{40,}={0,2}/g,
  /((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*)\S+/gi,
]

/** A short, single-line summary with anything that looks like a credential masked. */
export function summarizePrompt(prompt: string | null | undefined): string {
  let text = (prompt ?? '').replace(/\s+/g, ' ').trim()
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, (match, prefix?: string) =>
      typeof prefix === 'string' && match.startsWith(prefix) ? `${prefix}•••` : '•••',
    )
  }
  return text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS - 1)}…` : text
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readList<T>(raw: unknown, field: string, valid: (entry: unknown) => entry is T): T[] {
  if (!isObject(raw) || !Array.isArray(raw[field])) return []
  return (raw[field] as unknown[]).filter(valid)
}

function isProjectEntry(entry: unknown): entry is CloudProjectEntry {
  return (
    isObject(entry) &&
    typeof entry.key === 'string' &&
    typeof entry.name === 'string' &&
    typeof entry.device === 'string' &&
    typeof entry.updatedAt === 'number'
  )
}

function isSessionEntry(entry: unknown): entry is CloudSessionEntry {
  return (
    isObject(entry) &&
    typeof entry.id === 'string' &&
    typeof entry.title === 'string' &&
    typeof entry.device === 'string' &&
    typeof entry.modifiedAt === 'number'
  )
}

export function readProjects(raw: unknown): CloudProjectEntry[] {
  return readList(raw, 'projects', isProjectEntry)
}

export function readSessions(raw: unknown): CloudSessionEntry[] {
  return readList(raw, 'sessions', isSessionEntry)
}

/**
 * This device's entries replace whatever it published before; other devices' entries are kept.
 * The same repo seen on two devices stays as two entries, one per device.
 */
export function mergeProjects(
  remote: readonly CloudProjectEntry[],
  local: readonly CloudProjectEntry[],
  device: string,
): CloudProjectsPayload {
  const others = remote.filter((entry) => entry.device !== device)
  return { format: CLOUD_DOCUMENT_FORMAT, projects: [...others, ...local] }
}

/** Union by session id, newest copy wins, capped to the most recent sessions. */
export function mergeSessions(
  remote: readonly CloudSessionEntry[],
  local: readonly CloudSessionEntry[],
): CloudSessionsPayload {
  const byId = new Map<string, CloudSessionEntry>()
  for (const entry of [...remote, ...local]) {
    const known = byId.get(entry.id)
    if (!known || entry.modifiedAt >= known.modifiedAt) byId.set(entry.id, entry)
  }
  const sessions = [...byId.values()]
    .sort((a, b) => b.modifiedAt - a.modifiedAt)
    .slice(0, SESSION_LIMIT)
  return { format: CLOUD_DOCUMENT_FORMAT, sessions }
}

/** Projects other devices have that this device does not, matched by repo. */
export function projectsElsewhere(
  remote: readonly CloudProjectEntry[],
  local: readonly CloudProjectEntry[],
  device: string,
): CloudProjectEntry[] {
  const here = new Set(local.map((entry) => entry.key))
  const seen = new Set<string>()
  return remote
    .filter((entry) => entry.device !== device && !here.has(entry.key))
    .filter((entry) => (seen.has(entry.key) ? false : (seen.add(entry.key), true)))
    .sort((a, b) => a.name.localeCompare(b.name))
}

export function sessionsElsewhere(
  remote: readonly CloudSessionEntry[],
  device: string,
): CloudSessionEntry[] {
  return remote
    .filter((entry) => entry.device !== device)
    .sort((a, b) => b.modifiedAt - a.modifiedAt)
}
