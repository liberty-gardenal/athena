import { Check, CircleSlash, X } from 'lucide-react'
import { memo, useMemo } from 'react'

import type { ChatTask } from '../../lib/claudeChat/protocol'
import { useT } from '../../lib/i18n'
import styles from './AgentTree.module.css'
import { elapsedOf, formatElapsed, formatTokens, modelShortName } from './agentTasks'

/** What colors a node: the Claude model it runs on, or the cousin agent that took the task. */
export type AgentKind =
  'opus' | 'sonnet' | 'haiku' | 'fable' | 'codex' | 'antigravity' | 'kimi' | 'claude'

const COUSIN_KINDS = new Set<AgentKind>(['codex', 'antigravity', 'kimi'])

export function agentKind(task: Pick<ChatTask, 'agentType' | 'model'>): AgentKind {
  const type = task.agentType.toLowerCase()
  if (COUSIN_KINDS.has(type as AgentKind)) return type as AgentKind
  const model = (task.model ?? '').toLowerCase()
  for (const kind of ['opus', 'sonnet', 'haiku', 'fable'] as const) {
    if (model.includes(kind)) return kind
  }
  return 'claude'
}

export const KIND_LABELS: Record<AgentKind, string> = {
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  fable: 'Fable',
  codex: 'Codex',
  antigravity: 'Antigravity',
  kimi: 'Kimi',
  claude: 'Claude',
}

type Lead = { name: string; model: string | null; contextTokens: number; busy: boolean }

type Branch = { task: ChatTask; children: Branch[] }

/** The tasks as a tree under the lead: a task whose parent is not known hangs from the lead. */
export function agentBranches(tasks: Record<string, ChatTask>, order: readonly string[]): Branch[] {
  const known = new Set(order.filter((id) => tasks[id]))
  const byParent = new Map<string | null, string[]>()
  for (const id of known) {
    const parent = tasks[id].parentId && known.has(tasks[id].parentId!) ? tasks[id].parentId : null
    byParent.set(parent, [...(byParent.get(parent) ?? []), id])
  }
  const build = (parent: string | null): Branch[] =>
    (byParent.get(parent) ?? []).map((id) => ({ task: tasks[id], children: build(id) }))
  return build(null)
}

function StatusMark({ status }: { status: ChatTask['status'] }) {
  if (status === 'running') return <span className={styles.pulse} aria-hidden="true" />
  if (status === 'completed') return <Check size={11} className={styles.done} aria-hidden="true" />
  if (status === 'failed') return <X size={11} className={styles.failed} aria-hidden="true" />
  return <CircleSlash size={11} className={styles.stopped} aria-hidden="true" />
}

function Node({
  branch,
  now,
  selected,
  onSelect,
}: {
  branch: Branch
  now: number
  selected: string | null
  onSelect: (id: string) => void
}) {
  const t = useT()
  const { task } = branch
  const kind = agentKind(task)
  const model = modelShortName(task.model)
  return (
    <li className={styles.item}>
      <button
        type="button"
        className={styles.node}
        data-kind={kind}
        data-status={task.status}
        data-selected={selected === task.id}
        onClick={() => onSelect(task.id)}
        title={task.description || task.agentType}
      >
        <span className={styles.nodeHead}>
          <StatusMark status={task.status} />
          <span className={styles.nodeName}>{task.description || task.agentType}</span>
          <span className={styles.badge}>{KIND_LABELS[kind]}</span>
        </span>
        <span className={styles.nodeMeta}>
          {[
            COUSIN_KINDS.has(kind) ? t('agentTree.cousin') : (model ?? task.agentType),
            formatElapsed(elapsedOf(task, now)),
            task.tokens > 0 ? t('agentMap.tokens', { count: formatTokens(task.tokens) }) : null,
            branch.children.length
              ? t('agentTree.helpers', { count: branch.children.length })
              : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
        {task.status === 'running' && (task.activity || task.lastTool) ? (
          <span className={styles.activity}>{task.activity || task.lastTool}</span>
        ) : null}
      </button>
      {branch.children.length ? (
        <ul className={styles.children}>
          {branch.children.map((child) => (
            <Node
              key={child.task.id}
              branch={child}
              now={now}
              selected={selected}
              onSelect={onSelect}
            />
          ))}
        </ul>
      ) : null}
    </li>
  )
}

/**
 * The team as a live tree: the lead at the top, the agents it started below it and the helpers
 * they started in turn, each colored by its model (Opus, Sonnet, Haiku, Fable) or by the cousin
 * agent that took the task (Codex, Antigravity, Kimi).
 */
export const AgentTree = memo(function AgentTree({
  tasks,
  order,
  lead,
  now,
  selected,
  onSelect,
}: {
  tasks: Record<string, ChatTask>
  order: readonly string[]
  lead: Lead
  now: number
  selected: string | null
  onSelect: (id: string) => void
}) {
  const t = useT()
  const branches = useMemo(() => agentBranches(tasks, order), [tasks, order])
  const kinds = useMemo(
    () => [...new Set(order.filter((id) => tasks[id]).map((id) => agentKind(tasks[id])))],
    [tasks, order],
  )
  const leadKind = agentKind({ agentType: 'claude', model: lead.model })
  return (
    <div className={styles.tree}>
      {kinds.length ? (
        <div className={styles.legend} aria-label={t('agentTree.legend')}>
          {kinds.map((kind) => (
            <span key={kind} className={styles.legendItem} data-kind={kind}>
              {KIND_LABELS[kind]}
            </span>
          ))}
        </div>
      ) : null}
      <ul className={styles.root}>
        <li className={styles.item}>
          <div className={styles.node} data-kind={leadKind} data-lead="true">
            <span className={styles.nodeHead}>
              <StatusMark status={lead.busy ? 'running' : 'completed'} />
              <span className={styles.nodeName}>{lead.name}</span>
              <span className={styles.badge}>{t('agentTree.lead')}</span>
            </span>
            <span className={styles.nodeMeta}>
              {[
                modelShortName(lead.model),
                lead.contextTokens > 0
                  ? t('agentMap.inContext', { count: formatTokens(lead.contextTokens) })
                  : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </div>
          {branches.length ? (
            <ul className={styles.children}>
              {branches.map((branch) => (
                <Node
                  key={branch.task.id}
                  branch={branch}
                  now={now}
                  selected={selected}
                  onSelect={onSelect}
                />
              ))}
            </ul>
          ) : (
            <p className={styles.empty}>{t('agentTree.empty')}</p>
          )}
        </li>
      </ul>
    </div>
  )
})
