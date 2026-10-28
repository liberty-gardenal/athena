/** One-line descriptions and diffs for Claude's tool calls, kept pure so they can be tested. */

type Input = Record<string, unknown>

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** Shows a path relative to the working folder when it lives inside it. */
export function displayPath(path: string, cwd: string): string {
  if (!path) return ''
  const normalize = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '')
  const base = normalize(cwd)
  const target = normalize(path)
  if (base && (target === base || target.startsWith(`${base}/`))) {
    return target.slice(base.length + 1) || '.'
  }
  return target
}

function firstLine(value: string, max = 160): string {
  const line = value.split('\n').find((part) => part.trim()) ?? ''
  return line.length > max ? `${line.slice(0, max)}…` : line
}

export type ToolSummary = {
  /** Short tool label, such as `Bash` or `github · create_issue` for an MCP tool. */
  label: string
  /** What the call is about: a file, a command, a pattern. */
  target: string
  /** Render `target` in the monospace face (commands, paths, patterns). */
  mono: boolean
}

export function summarizeTool(name: string, input: Input, cwd: string): ToolSummary {
  const path = (key: string) => displayPath(text(input[key]), cwd)
  switch (name) {
    case 'Bash':
      return { label: 'Bash', target: firstLine(text(input.command)), mono: true }
    case 'BashOutput':
    case 'KillShell':
    case 'KillBash':
      return { label: name, target: text(input.bash_id) || text(input.shell_id), mono: true }
    case 'Read': {
      const offset = typeof input.offset === 'number' ? input.offset : null
      const limit = typeof input.limit === 'number' ? input.limit : null
      const range =
        offset !== null ? ` :${offset}${limit !== null ? `-${offset + limit}` : ''}` : ''
      return { label: 'Read', target: `${path('file_path')}${range}`, mono: true }
    }
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      return { label: name, target: path('file_path'), mono: true }
    case 'NotebookEdit':
      return { label: name, target: path('notebook_path'), mono: true }
    case 'Glob':
      return { label: 'Glob', target: text(input.pattern), mono: true }
    case 'Grep': {
      const where = text(input.path) ? ` · ${path('path')}` : ''
      return { label: 'Grep', target: `${text(input.pattern)}${where}`, mono: true }
    }
    case 'WebFetch':
      return { label: 'WebFetch', target: text(input.url), mono: true }
    case 'WebSearch':
      return { label: 'WebSearch', target: text(input.query), mono: false }
    case 'Task':
    case 'Agent': {
      const kind = text(input.subagent_type)
      return {
        label: kind ? `${name} · ${kind}` : name,
        target: text(input.description) || firstLine(text(input.prompt)),
        mono: false,
      }
    }
    case 'Skill':
      return { label: 'Skill', target: text(input.skill) || text(input.command), mono: true }
    case 'TodoWrite':
      return { label: 'TodoWrite', target: '', mono: false }
    case 'ExitPlanMode':
      return { label: 'ExitPlanMode', target: '', mono: false }
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
      const label = mcp ? `${mcp[1]} · ${mcp[2]}` : name
      const firstString = Object.values(input).find(
        (value): value is string => typeof value === 'string' && value.trim() !== '',
      )
      return { label, target: firstString ? firstLine(firstString) : '', mono: false }
    }
  }
}

export type DiffLine = { kind: 'add' | 'remove' | 'context'; text: string }

function splitLines(value: string): string[] {
  if (!value) return []
  return value.replace(/\n$/, '').split('\n')
}

/**
 * A line diff of one replacement. Shared leading and trailing lines become context, so a
 * one-line change inside a large block reads as one line removed and one added.
 */
export function diffReplacement(oldText: string, newText: string): DiffLine[] {
  const before = splitLines(oldText)
  const after = splitLines(newText)
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let endBefore = before.length
  let endAfter = after.length
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--
    endAfter--
  }
  return [
    ...before.slice(0, start).map((line) => ({ kind: 'context' as const, text: line })),
    ...before.slice(start, endBefore).map((line) => ({ kind: 'remove' as const, text: line })),
    ...after.slice(start, endAfter).map((line) => ({ kind: 'add' as const, text: line })),
    ...before.slice(endBefore).map((line) => ({ kind: 'context' as const, text: line })),
  ]
}

/** A unified diff as diff lines; hunk headers become a gap marker. */
export function unifiedDiff(diff: string): DiffLine[] {
  const lines: DiffLine[] = []
  for (const line of splitLines(diff)) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) continue
    if (line.startsWith('@@')) {
      if (lines.length) lines.push({ kind: 'context', text: '⋯' })
    } else if (line.startsWith('+')) lines.push({ kind: 'add', text: line.slice(1) })
    else if (line.startsWith('-')) lines.push({ kind: 'remove', text: line.slice(1) })
    else lines.push({ kind: 'context', text: line.startsWith(' ') ? line.slice(1) : line })
  }
  return lines
}

/** Every replacement an Edit, MultiEdit or Write call makes, as diff lines. */
export function toolDiff(name: string, input: Input): DiffLine[] | null {
  // Codex reports its edits as a unified diff.
  if (name === 'Edit' && typeof input.diff === 'string') return unifiedDiff(input.diff)
  if (name === 'Edit') return diffReplacement(text(input.old_string), text(input.new_string))
  if (name === 'MultiEdit' && Array.isArray(input.edits)) {
    return input.edits.flatMap((edit, index) => {
      const item = (edit ?? {}) as Input
      const lines = diffReplacement(text(item.old_string), text(item.new_string))
      return index > 0 ? [{ kind: 'context' as const, text: '⋯' }, ...lines] : lines
    })
  }
  if (name === 'Write')
    return splitLines(text(input.content)).map((line) => ({ kind: 'add', text: line }))
  return null
}

export function diffStats(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of lines) {
    if (line.kind === 'add') added++
    else if (line.kind === 'remove') removed++
  }
  return { added, removed }
}

/** Compact token count: 950, 12.4k, 1.2M. */
export function formatTokens(count: number): string {
  if (count < 1000) return String(count)
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`
  return `${(count / 1_000_000).toFixed(1)}M`
}
