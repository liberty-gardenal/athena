import { listProjectFiles } from '../tauri'

/**
 * `@` mentions in the composer: the project's files, ranked as the person types. The list is
 * read once per folder and kept briefly, so typing never waits on the disk.
 */

const TTL_MS = 30_000
const cache = new Map<string, { at: number; files: Promise<string[]> }>()

export function projectFiles(cwd: string): Promise<string[]> {
  const hit = cache.get(cwd)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.files
  const files = listProjectFiles(cwd).catch(() => [] as string[])
  cache.set(cwd, { at: Date.now(), files })
  return files
}

export function resetMentionsForTests(): void {
  cache.clear()
}

/** The `@query` being typed right before the caret, or undefined when there is none. */
export function mentionQueryAt(text: string, caret: number): string | undefined {
  return /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, caret))?.[1]
}

/** `/query` while the message is only a command being typed. */
export function slashQueryOf(text: string): string | undefined {
  return /^\/(\S*)$/.exec(text)?.[1]
}

function subsequenceGaps(haystack: string, needle: string): number | null {
  let from = 0
  let gaps = 0
  for (const char of needle) {
    const at = haystack.indexOf(char, from)
    if (at < 0) return null
    gaps += at - from
    from = at + 1
  }
  return gaps
}

/**
 * Files for a query, best first: the name starting with it, then containing it, then the path
 * containing it, then its letters in order (fewer gaps first). Shorter paths break ties.
 */
export function rankFiles(files: readonly string[], query: string, limit = 50): string[] {
  const q = query.toLowerCase()
  if (!q) {
    return [...files]
      .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
      .slice(0, limit)
  }
  const scored: { path: string; score: number }[] = []
  for (const path of files) {
    const lower = path.toLowerCase()
    const name = lower.slice(lower.lastIndexOf('/') + 1)
    let score: number
    if (name.startsWith(q)) score = 0
    else if (name.includes(q)) score = 1
    else if (lower.includes(q)) score = 2
    else {
      const gaps = subsequenceGaps(lower, q)
      if (gaps === null) continue
      score = 3 + Math.min(gaps, 500) / 500
    }
    scored.push({ path, score: score + path.length / 10_000 })
  }
  return scored
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map((entry) => entry.path)
}

/** Replaces the `@query` before the caret with the chosen path; returns the text and new caret. */
export function insertMention(
  text: string,
  caret: number,
  path: string,
): { text: string; caret: number } {
  const before = text.slice(0, caret)
  const start = before.lastIndexOf('@')
  if (start < 0) return { text, caret }
  const mention = `@${path} `
  const next = `${text.slice(0, start)}${mention}${text.slice(caret).replace(/^\s+/, '')}`
  return { text: next, caret: start + mention.length }
}
