import { type ChatItem, type ChatTask, latestTodos } from './protocol'

/**
 * The Kanban view of a Claude chat: the lead's plan (its TodoWrite list) and the agents it started,
 * as cards in To do / Working / Done. With the Kanban tool on, the lead is asked to keep every
 * deliverable in its plan, and the person's comments on a card come back to it as messages.
 */

export type KanbanColumn = 'todo' | 'working' | 'done'

export type KanbanCard = {
  /** Stable while the card lives: the plan item text, or the agent's tool call id. */
  key: string
  title: string
  detail: string
  column: KanbanColumn
  source: 'plan' | 'agent'
  /** The agent's model or cousin, for its color. */
  agent?: Pick<ChatTask, 'agentType' | 'model'>
  failed?: boolean
}

export const KANBAN_PROMPT = `Kanban: the person follows your work on a Kanban board built from your TodoWrite list. Keep every deliverable of a task in it from the start, one item per deliverable the person could check (not per small step), mark each in_progress while you or an agent work on it and completed only when it is done and checked. Messages that start with [Kanban] are the person's comments on a card: act on them, update the item, and say briefly what changed.`

function planColumn(status: string): KanbanColumn {
  if (status === 'completed') return 'done'
  if (status === 'in_progress') return 'working'
  return 'todo'
}

export function kanbanCards(
  items: readonly ChatItem[],
  tasks: Record<string, ChatTask>,
  order: readonly string[],
): KanbanCard[] {
  const plan: KanbanCard[] = latestTodos(items)
    .filter((todo) => todo.content.trim())
    .map((todo) => ({
      key: `plan:${todo.content}`,
      title: todo.content,
      detail: todo.status === 'in_progress' ? (todo.activeForm ?? '') : '',
      column: planColumn(todo.status),
      source: 'plan',
    }))
  const agents: KanbanCard[] = order
    .map((id) => tasks[id])
    .filter((task): task is ChatTask => Boolean(task))
    .map((task) => ({
      key: `agent:${task.id}`,
      title: task.description || task.agentType,
      detail: task.status === 'running' ? task.activity || task.lastTool || '' : task.summary,
      column: task.status === 'running' ? 'working' : 'done',
      source: 'agent',
      agent: { agentType: task.agentType, model: task.model },
      failed: task.status === 'failed' || task.status === 'stopped',
    }))
  return [...plan, ...agents]
}

export type KanbanAction = 'comment' | 'approve' | 'redo'

/** The message a card action sends to the chat. */
export function kanbanMessage(action: KanbanAction, card: KanbanCard, comment: string): string {
  const note = comment.trim()
  if (action === 'approve') {
    return `[Kanban] "${card.title}" is approved.${note ? ` ${note}` : ''}`
  }
  if (action === 'redo') {
    return `[Kanban] Redo "${card.title}": ${note || 'it is not right yet; check it again and fix it.'}`
  }
  return `[Kanban] About "${card.title}": ${note}`
}

/** `--append-system-prompt` text for a Claude chat: master mode's, the Kanban's, or both. */
export function withKanbanPrompt(args: readonly string[], kanban: boolean): string[] {
  if (!kanban) return [...args]
  const at = args.indexOf('--append-system-prompt')
  if (at >= 0 && args[at + 1] !== undefined) {
    const next = [...args]
    next[at + 1] = `${args[at + 1]}\n\n${KANBAN_PROMPT}`
    return next
  }
  return [...args, '--append-system-prompt', KANBAN_PROMPT]
}
