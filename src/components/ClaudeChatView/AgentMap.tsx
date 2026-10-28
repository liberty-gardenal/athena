import { ArrowLeft, Network, X } from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { usePolling } from '../../hooks/usePolling'
import type { ChatTask, ChatToolResult } from '../../lib/claudeChat/protocol'
import { useT } from '../../lib/i18n'
import styles from './AgentMap.module.css'
import { elapsedOf, formatElapsed, formatTokens, modelShortName, orderedTasks } from './agentTasks'
import { ChatMarkdown } from './ChatMarkdown'

type Lead = { name: string; model: string | null; contextTokens: number }

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  usePolling(() => setNow(Date.now()), 1000, active)
  return now
}

/** The line above the composer: how many agents, how many still working, what they spent. */
export const AgentStrip = memo(function AgentStrip({
  tasks,
  order,
  lead,
  toolResults,
}: {
  tasks: Record<string, ChatTask>
  order: readonly string[]
  lead: Lead
  toolResults: Record<string, ChatToolResult>
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  if (order.length === 0) return null
  const running = order.filter((id) => tasks[id].status === 'running').length
  const tokens = order.reduce((sum, id) => sum + tasks[id].tokens, 0)
  return (
    <>
      <button
        type="button"
        className={styles.strip}
        data-running={running > 0}
        onClick={() => setOpen(true)}
        title={t('agentMap.open')}
      >
        <span className={styles.dot} data-status={running > 0 ? 'running' : 'completed'} />
        <Network size={13} />
        <span>
          {t('agentMap.stripCount', { count: order.length })}
          {running > 0 ? ` · ${t('agentMap.stripRunning', { count: running })}` : ''}
          {tokens > 0 ? ` · ${t('agentMap.tokens', { count: formatTokens(tokens) })}` : ''}
        </span>
        <span className={styles.stripAction}>{t('agentMap.view')}</span>
      </button>
      {open ? (
        <AgentMapDialog
          tasks={tasks}
          order={order}
          lead={lead}
          toolResults={toolResults}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  )
})

function statusKey(status: ChatTask['status']) {
  return status === 'running'
    ? 'agentMap.statusRunning'
    : status === 'failed'
      ? 'agentMap.statusFailed'
      : status === 'stopped'
        ? 'agentMap.statusStopped'
        : 'agentMap.statusDone'
}

function StatusLabel({ status }: { status: ChatTask['status'] }) {
  const t = useT()
  return <span className={styles.status}>{t(statusKey(status))}</span>
}

function AgentDetails({
  task,
  result,
  now,
  onBack,
}: {
  task: ChatTask
  result: ChatToolResult | undefined
  now: number
  onBack: () => void
}) {
  const t = useT()
  const output = result?.content || task.summary
  const model = modelShortName(task.model)
  return (
    <div className={styles.details}>
      <button type="button" className={styles.back} onClick={onBack}>
        <ArrowLeft size={13} /> {t('agentMap.back')}
      </button>
      <div className={styles.detailsHead}>
        <span className={styles.dot} data-status={task.status} />
        <span className={styles.detailsTitle}>{task.description || task.agentType}</span>
      </div>
      <dl className={styles.facts}>
        <dt>{t('agentMap.agent')}</dt>
        <dd>{task.agentType}</dd>
        <dt>{t('agentMap.model')}</dt>
        <dd>{model ?? t('agentMap.inherited')}</dd>
        <dt>{t('agentMap.state')}</dt>
        <dd>
          <StatusLabel status={task.status} />
          {task.background ? ` · ${t('agentMap.background')}` : ''}
        </dd>
        <dt>{t('agentMap.time')}</dt>
        <dd>{formatElapsed(elapsedOf(task, now))}</dd>
        <dt>{t('agentMap.spent')}</dt>
        <dd>
          {t('agentMap.tokens', { count: formatTokens(task.tokens) })} ·{' '}
          {t('agentMap.toolUses', { count: task.toolUses })}
        </dd>
        {task.status === 'running' && (task.activity || task.lastTool) ? (
          <>
            <dt>{t('agentMap.now')}</dt>
            <dd>{task.activity || task.lastTool}</dd>
          </>
        ) : null}
      </dl>
      {task.prompt ? (
        <details className={styles.section}>
          <summary>{t('agentMap.brief')}</summary>
          <pre className={styles.brief}>{task.prompt}</pre>
        </details>
      ) : null}
      <section className={styles.section}>
        <span className={styles.sectionTitle}>{t('agentMap.result')}</span>
        {output ? (
          <div className={styles.result} data-error={result?.isError === true}>
            <ChatMarkdown content={output} />
          </div>
        ) : (
          <span className={styles.muted}>
            {task.status === 'running' ? t('agentMap.waiting') : t('agentMap.noResult')}
          </span>
        )}
      </section>
    </div>
  )
}

/** The whole team: the lead on the left, every agent it started on the right. */
export function AgentMapDialog({
  tasks,
  order,
  lead,
  toolResults,
  onClose,
}: {
  tasks: Record<string, ChatTask>
  order: readonly string[]
  lead: Lead
  toolResults: Record<string, ChatToolResult>
  onClose: () => void
}) {
  const t = useT()
  const [selected, setSelected] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const rows = useMemo(() => orderedTasks(tasks, order), [tasks, order])
  const anyRunning = rows.some(({ task }) => task.status === 'running')
  const now = useNow(anyRunning)

  useEffect(() => {
    dialogRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      if (selected) setSelected(null)
      else onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [selected, onClose])

  const current = selected ? tasks[selected] : null
  const leadModel = modelShortName(lead.model)
  return createPortal(
    <div className={styles.backdrop} onMouseDown={onClose}>
      <div
        ref={dialogRef}
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-label={t('agentMap.title')}
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className={styles.header}>
          <div>
            <h2 className={styles.title}>{t('agentMap.title')}</h2>
            <span className={styles.subtitle}>
              {t('agentMap.subtitle', { count: rows.length })}
            </span>
          </div>
          <button
            type="button"
            className={styles.close}
            onClick={onClose}
            aria-label={t('agentMap.close')}
          >
            <X size={16} />
          </button>
        </header>
        {current ? (
          <AgentDetails
            task={current}
            result={toolResults[current.id]}
            now={now}
            onBack={() => setSelected(null)}
          />
        ) : (
          <div className={styles.map}>
            <div className={styles.leadColumn}>
              <div className={styles.node} data-lead>
                <span className={styles.nodeTitle}>
                  <span className={styles.dot} data-status={anyRunning ? 'running' : 'idle'} />
                  {lead.name}
                </span>
                <span className={styles.nodeMeta}>
                  {[
                    leadModel,
                    lead.contextTokens > 0
                      ? t('agentMap.inContext', { count: formatTokens(lead.contextTokens) })
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </div>
            </div>
            <ul className={styles.children}>
              {rows.map(({ task, depth }) => (
                <li
                  key={task.id}
                  className={styles.child}
                  style={{ paddingLeft: depth * 22 }}
                  data-nested={depth > 0}
                >
                  <button
                    type="button"
                    className={styles.node}
                    onClick={() => setSelected(task.id)}
                    data-status={task.status}
                  >
                    <span className={styles.nodeTitle}>
                      <span className={styles.dot} data-status={task.status} />
                      <span className={styles.nodeName}>{task.description || task.agentType}</span>
                    </span>
                    <span className={styles.nodeMeta}>
                      {[
                        modelShortName(task.model) ?? task.agentType,
                        task.status === 'running' ? null : t(statusKey(task.status)),
                        formatElapsed(elapsedOf(task, now)),
                        // A background agent reports no usage until it ends; "0 tokens" read
                        // as an agent that never did anything.
                        task.tokens > 0
                          ? t('agentMap.tokens', { count: formatTokens(task.tokens) })
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
