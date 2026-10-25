import {
  type CloudProjectEntry,
  type CloudSessionEntry,
  mergeProjects,
  mergeSessions,
  projectKey,
  projectsElsewhere,
  readProjects,
  readSessions,
  sessionsElsewhere,
  summarizePrompt,
} from './cloudDocuments'
import { isMacOS, isWindows } from './platform'
import { readScopedStorage, writeScopedStorage } from './storageNamespace'
import {
  type CloudDocumentName,
  cloudSyncPullDoc,
  cloudSyncPushDoc,
  cloudSyncRemoteRevisions,
  cloudSyncRepoRemotes,
  listClaudeSessions,
  pluginSetEnabled,
  pluginsList,
} from './tauri'
import { getProjectDefaultCwd, getProjectRepoRoot } from './terminalFactory'
import type { Preferences, Project } from './types'

export const CLOUD_PAYLOAD_FORMAT = 1

// Free-tier cloud sync covers identity, theme and UI preferences only.
// Keep this an include-list: `Preferences` also holds secrets (Spotify
// credentials) and machine-local state that must never leave the device.
const SYNCED_PREFERENCE_KEYS = [
  'language',
  'uiTheme',
  'visualStyle',
  'motionPreference',
  'appIconTheme',
  'uiZoom',
  'windowOpacity',
  'terminalTheme',
  'enabledAgents',
  'workspaceFlat',
  'displayName',
  'profileImageUrl',
  'alwaysStartOnHome',
  'alwaysStartUnrestricted',
  'topbarStyle',
  'viewPlacements',
  'discordRichPresenceEnabled',
  'topbarShowClaudeUsage',
  'topbarShowCodexUsage',
  'topbarShowAntigravityUsage',
  'topbarShowKimiUsage',
  'topbarShowSync',
  'topbarShowProfile',
  'topbarShowMemory',
  'topbarShowRouter9',
  'enabledFeatures',
  'playwrightBrowserMode',
  'playwrightDedicatedHeadless',
  'mcpDefaultScope',
  'notifyOnLimitReset',
  'dictationEnabled',
  'spawnConcurrency',
  'nodeHeapProfile',
  'leftSidebarVisible',
  'rightSidebarVisible',
  'leftSidebarWidth',
  'rightSidebarWidth',
] as const satisfies readonly (keyof Preferences)[]

export type CloudPayload = {
  format: number
  preferences: Partial<Preferences>
  plugins: { enabled: string[]; disabled: string[] }
}

export async function buildCloudPayload(preferences: Preferences): Promise<CloudPayload> {
  const prefs: Record<string, unknown> = {}
  for (const key of SYNCED_PREFERENCE_KEYS) {
    const value = preferences[key]
    if (value !== undefined) prefs[key] = value
  }
  const plugins = await pluginsList()
  return {
    format: CLOUD_PAYLOAD_FORMAT,
    preferences: prefs as Partial<Preferences>,
    plugins: {
      enabled: plugins.filter((p) => p.enabled).map((p) => p.id),
      disabled: plugins.filter((p) => !p.enabled).map((p) => p.id),
    },
  }
}

export async function applyCloudPayload(
  raw: unknown,
  setPreferences: (patch: Partial<Preferences>) => void,
): Promise<boolean> {
  if (typeof raw !== 'object' || raw === null) return false
  const payload = raw as Partial<CloudPayload>
  if (typeof payload.format !== 'number') return false

  const remotePrefs =
    typeof payload.preferences === 'object' && payload.preferences !== null
      ? (payload.preferences as Record<string, unknown>)
      : {}
  const patch: Record<string, unknown> = {}
  for (const key of SYNCED_PREFERENCE_KEYS) {
    if (remotePrefs[key] !== undefined) patch[key] = remotePrefs[key]
  }
  if (Object.keys(patch).length > 0) setPreferences(patch as Partial<Preferences>)

  const enabled = new Set(Array.isArray(payload.plugins?.enabled) ? payload.plugins.enabled : [])
  const disabled = new Set(Array.isArray(payload.plugins?.disabled) ? payload.plugins.disabled : [])
  if (enabled.size > 0 || disabled.size > 0) {
    const installed = await pluginsList()
    for (const plugin of installed) {
      const shouldEnable = enabled.has(plugin.id) ? true : disabled.has(plugin.id) ? false : null
      if (shouldEnable !== null && shouldEnable !== plugin.enabled) {
        await pluginSetEnabled(plugin.id, shouldEnable)
      }
    }
  }
  return true
}

/* ---- account sync: preferences, projects and the conversation index ---- */

const DEVICE_KEY = 'cloud-device-id'
const PUSHED_HASH_KEY = 'cloud-pushed-preferences'
const PROJECT_LIMIT = 30
const SESSIONS_PER_PROJECT = 40

/** A random id per install, so this device can replace what it published before. */
export function cloudDeviceId(): string {
  try {
    const known = readScopedStorage(DEVICE_KEY)
    if (known) return known
    const id = crypto.randomUUID()
    writeScopedStorage(DEVICE_KEY, id)
    return id
  } catch {
    return 'unknown-device'
  }
}

export function cloudDeviceLabel(): string {
  if (isMacOS()) return 'macOS'
  if (isWindows()) return 'Windows'
  return 'Linux'
}

function projectFolder(project: Project, projects: Project[]): string {
  return getProjectRepoRoot(project) || getProjectDefaultCwd(project, projects)
}

function baseName(path: string): string {
  return (
    path
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .pop() ?? path
  )
}

export type LocalProjects = {
  entries: CloudProjectEntry[]
  /** The folder each entry was read from, used to find that project's conversations. */
  folders: Map<string, CloudProjectEntry>
}

export async function localProjectEntries(
  projects: Project[],
  device: string,
  deviceLabel: string,
): Promise<LocalProjects> {
  const candidates = projects
    .filter((project) => !project.archived)
    .map((project) => ({ project, folder: projectFolder(project, projects) }))
    .filter((entry) => entry.folder)
    .slice(0, PROJECT_LIMIT)
  const remotes = await cloudSyncRepoRemotes(candidates.map((entry) => entry.folder)).catch(
    () => ({}) as Record<string, string | null>,
  )
  const now = Date.now()
  const folders = new Map<string, CloudProjectEntry>()
  const entries = candidates.map(({ project, folder }) => {
    const repoUrl = remotes[folder] ?? null
    const entry: CloudProjectEntry = {
      key: projectKey(repoUrl, device, project.id),
      name: project.name,
      repoUrl,
      folderName: baseName(folder),
      color: project.color,
      device,
      deviceLabel,
      updatedAt: now,
    }
    if (!folders.has(folder)) folders.set(folder, entry)
    return entry
  })
  return { entries, folders }
}

export async function localSessionEntries(
  folders: Map<string, CloudProjectEntry>,
  device: string,
  deviceLabel: string,
): Promise<CloudSessionEntry[]> {
  const sessions: CloudSessionEntry[] = []
  for (const [folder, entry] of folders) {
    const metas = await listClaudeSessions(folder).catch(() => [])
    for (const meta of [...metas]
      .sort((a, b) => b.modified_at_ms - a.modified_at_ms)
      .slice(0, SESSIONS_PER_PROJECT)) {
      sessions.push({
        id: meta.id,
        agent: 'claude',
        projectKey: entry.key,
        projectName: entry.name,
        title: summarizePrompt(meta.title || meta.first_user_prompt) || meta.id.slice(0, 8),
        summary: summarizePrompt(meta.first_user_prompt),
        messageCount: meta.message_count,
        modifiedAt: meta.modified_at_ms,
        device,
        deviceLabel,
      })
    }
  }
  return sessions
}

async function pullOptional(doc: CloudDocumentName): Promise<unknown | null> {
  try {
    return (await cloudSyncPullDoc(doc)).payload
  } catch (error) {
    if (String(error).includes('no_remote')) return null
    throw error
  }
}

/** Pull, merge with this device, and write back only when something changed. */
async function syncMergedDocument<T>(
  doc: CloudDocumentName,
  merge: (remote: unknown | null) => T,
): Promise<{ remote: unknown | null; merged: T }> {
  for (let attempt = 0; ; attempt++) {
    const remote = await pullOptional(doc)
    const merged = merge(remote)
    if (JSON.stringify(merged) === JSON.stringify(remote)) return { remote, merged }
    try {
      await cloudSyncPushDoc(doc, merged)
      return { remote, merged }
    } catch (error) {
      if (attempt === 0 && String(error).includes('revision_conflict')) continue
      throw error
    }
  }
}

export type CloudSyncResult = {
  projectsElsewhere: CloudProjectEntry[]
  sessionsElsewhere: CloudSessionEntry[]
  pulledPreferences: boolean
}

/**
 * One full sync. Preferences are last-writer-wins: they come down when another device saved
 * since this one last looked, and go up when they changed here. Projects and the conversation
 * index are merged so every device keeps its own entries.
 */
export async function runCloudSync(
  preferences: Preferences,
  projects: Project[],
  setPreferences: (patch: Partial<Preferences>) => void,
): Promise<CloudSyncResult> {
  const device = cloudDeviceId()
  const label = cloudDeviceLabel()
  const revisions = await cloudSyncRemoteRevisions()

  let pulledPreferences = false
  const [remoteRevision, knownRevision] = revisions.preferences ?? [0, 0]
  if (remoteRevision > knownRevision) {
    const doc = await cloudSyncPullDoc('preferences')
    pulledPreferences = await applyCloudPayload(doc.payload, setPreferences)
  } else {
    const payload = await buildCloudPayload(preferences)
    const hash = JSON.stringify(payload)
    if (remoteRevision === 0 || readScopedStorage(PUSHED_HASH_KEY) !== hash) {
      await cloudSyncPushDoc('preferences', payload)
      writeScopedStorage(PUSHED_HASH_KEY, hash)
    }
  }

  const localProjects = await localProjectEntries(projects, device, label)
  const projectsDoc = await syncMergedDocument('projects', (remote) => {
    const merged = mergeProjects(readProjects(remote), localProjects.entries, device)
    // An unchanged list keeps the timestamps it already had, so it is not rewritten every sync.
    const before = new Map(readProjects(remote).map((p) => [`${p.device}:${p.key}`, p]))
    merged.projects = merged.projects.map((entry) => {
      const prior = before.get(`${entry.device}:${entry.key}`)
      return prior &&
        JSON.stringify({ ...prior, updatedAt: 0 }) === JSON.stringify({ ...entry, updatedAt: 0 })
        ? prior
        : entry
    })
    return merged
  })

  const localSessions = await localSessionEntries(localProjects.folders, device, label)
  const sessionsDoc = await syncMergedDocument('sessions', (remote) =>
    mergeSessions(readSessions(remote), localSessions),
  )

  return {
    projectsElsewhere: projectsElsewhere(
      projectsDoc.merged.projects,
      localProjects.entries,
      device,
    ),
    sessionsElsewhere: sessionsElsewhere(sessionsDoc.merged.sessions, device),
    pulledPreferences,
  }
}
