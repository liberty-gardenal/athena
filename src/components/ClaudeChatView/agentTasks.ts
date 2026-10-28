import type { ChatTask } from '../../lib/claudeChat/protocol'

const COUSIN_NAMES: Record<string, string> = {
  codex: 'Codex',
  kimi: 'Kimi',
  antigravity: 'Antigravity',
}

/** "claude-opus-5-5" → "Opus 5.5", "fable" → "Fable": the name a person knows the model by. */
export function modelShortName(model: string | null | undefined): string | null {
  if (!model) return null
  if (COUSIN_NAMES[model]) return COUSIN_NAMES[model]
  const match = /(opus|sonnet|haiku|fable)(?:[-.](\d+)(?:[-.](\d+))?)?/i.exec(model)
  if (!match) return model
  const family = match[1][0].toUpperCase() + match[1].slice(1).toLowerCase()
  const version = match[2] ? ` ${match[2]}${match[3] ? `.${match[3]}` : ''}` : ''
  return family + version
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(seconds / 60)
  return minutes > 0 ? `${minutes}m ${String(seconds % 60).padStart(2, '0')}s` : `${seconds}s`
}

export function elapsedOf(task: ChatTask, now: number): number {
  if (task.status === 'running') return now - task.startedAt
  if (task.durationMs) return task.durationMs
  return (task.endedAt ?? now) - task.startedAt
}

/** Agents in the order the map draws them: each one right under the agent that started it. */
export function orderedTasks(
  tasks: Record<string, ChatTask>,
  order: readonly string[],
): { task: ChatTask; depth: number }[] {
  const known = new Set(order)
  const children = new Map<string | null, string[]>()
  for (const id of order) {
    const parent = tasks[id].parentId && known.has(tasks[id].parentId!) ? tasks[id].parentId : null
    children.set(parent, [...(children.get(parent) ?? []), id])
  }
  const out: { task: ChatTask; depth: number }[] = []
  const walk = (parent: string | null, depth: number) => {
    for (const id of children.get(parent) ?? []) {
      out.push({ task: tasks[id], depth })
      walk(id, depth + 1)
    }
  }
  walk(null, 0)
  return out
}
