/**
 * Media paths in chat text: the videos an agent delivers ("saved to output/final.mp4") and the
 * files a person attaches. The chat plays them inline through the `athena-media` scheme.
 */

export const VIDEO_EXTENSIONS = ['mp4', 'mov', 'm4v', 'webm'] as const
export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp'] as const

/** How many players one message shows; a listing of dozens of files stays text. */
const MAX_VIDEOS = 6

function extension(path: string): string {
  return /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? ''
}

export function isVideoPath(path: string): boolean {
  return (VIDEO_EXTENSIONS as readonly string[]).includes(extension(path))
}

export function isImagePath(path: string): boolean {
  return (IMAGE_EXTENSIONS as readonly string[]).includes(extension(path))
}

function isAbsolute(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)
}

function join(cwd: string, relative: string): string {
  const separator = cwd.includes('\\') && !cwd.includes('/') ? '\\' : '/'
  const base = cwd.replace(/[\\/]+$/, '')
  return `${base}${separator}${relative.replace(/^\.[\\/]/, '')}`
}

const VIDEO_TOKEN = new RegExp(
  String.raw`[^\s\`'"()<>\[\]|*]+\.(?:${VIDEO_EXTENSIONS.join('|')})(?![A-Za-z0-9]|\.[A-Za-z0-9])`,
  'gi',
)

/**
 * Local video files a text names, absolute or relative to the chat's folder, in order and without
 * repeats. URLs and home-relative paths (`~/…`) are left out: the first is not local and the
 * second cannot be resolved here without guessing.
 */
export function videoPathsIn(text: string, cwd: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(VIDEO_TOKEN)) {
    let token = match[0].replace(/^file:\/\//i, '')
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token) || token.startsWith('~')) continue
    if (token.startsWith('@')) token = token.slice(1)
    const path = isAbsolute(token) ? token : cwd ? join(cwd, token) : ''
    if (path && !found.includes(path)) found.push(path)
    if (found.length >= MAX_VIDEOS) break
  }
  return found
}

/** `12.4` → `0:12.4`, `75` → `1:15.0`. */
export function formatTimestamp(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0)
  const minutes = Math.floor(safe / 60)
  const rest = (safe - minutes * 60).toFixed(1).padStart(4, '0')
  return `${minutes}:${rest}`
}

/** The file name of a path, for labels. */
export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

/** What the agent receives for attached files: one path per line, which every agent can open. */
export function attachmentsText(text: string, paths: readonly string[]): string {
  if (!paths.length) return text
  const list = paths.map((path) => `- ${path}`).join('\n')
  return text.trim() ? `${text}\n\nAttached files:\n${list}` : `Attached files:\n${list}`
}
