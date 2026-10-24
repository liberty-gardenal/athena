import { ChevronRight } from 'lucide-react'
import { memo, useMemo, useState } from 'react'

import type { ChatToolBlock, ChatToolResult } from '../../lib/claudeChat/protocol'
import { useT } from '../../lib/i18n'
import styles from './ClaudeChatView.module.css'
import { type DiffLine, diffStats, summarizeTool, toolDiff } from './toolSummary'

const PREVIEW_LINES = 14

export type ToolState = 'running' | 'waiting' | 'done' | 'error' | 'stopped'

function DiffView({ lines }: { lines: DiffLine[] }) {
  const t = useT()
  const [all, setAll] = useState(false)
  const shown = all ? lines : lines.slice(0, PREVIEW_LINES * 2)
  return (
    <div className={styles.diff}>
      {shown.map((line, index) => (
        <div
          key={index}
          className={
            line.kind === 'add'
              ? styles.diffAdd
              : line.kind === 'remove'
                ? styles.diffRemove
                : styles.diffContext
          }
        >
          <span className={styles.diffSign}>
            {line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '}
          </span>
          <span>{line.text || ' '}</span>
        </div>
      ))}
      {lines.length > shown.length || all ? (
        <button type="button" className={styles.moreButton} onClick={() => setAll(!all)}>
          {all
            ? t('claudeChat.showLess')
            : t('claudeChat.showMore', { count: lines.length - shown.length })}
        </button>
      ) : null}
    </div>
  )
}

function OutputView({ text, isError }: { text: string; isError: boolean }) {
  const t = useT()
  const [all, setAll] = useState(false)
  const lines = useMemo(() => text.replace(/\n+$/, '').split('\n'), [text])
  const shown = all ? lines : lines.slice(0, PREVIEW_LINES)
  if (!text.trim()) return null
  return (
    <div className={styles.toolSection}>
      <pre className={`${styles.output} ${isError ? styles.outputError : ''}`}>
        {shown.join('\n')}
      </pre>
      {lines.length > PREVIEW_LINES ? (
        <button type="button" className={styles.moreButton} onClick={() => setAll(!all)}>
          {all
            ? t('claudeChat.showLess')
            : t('claudeChat.showMore', { count: lines.length - PREVIEW_LINES })}
        </button>
      ) : null}
    </div>
  )
}

function TodoList({ input }: { input: Record<string, unknown> }) {
  const todos = Array.isArray(input.todos) ? (input.todos as Record<string, unknown>[]) : []
  return (
    <ul className={styles.todoList}>
      {todos.map((todo, index) => {
        const status = String(todo.status ?? '')
        return (
          <li key={index} className={styles.todoItem} data-status={status}>
            <span className={styles.todoBox} aria-hidden />
            <span>{String(todo.content ?? '')}</span>
          </li>
        )
      })}
    </ul>
  )
}

function InputView({ name, input }: { name: string; input: Record<string, unknown> }) {
  if (name === 'Bash' && typeof input.command === 'string') {
    return <pre className={styles.command}>{input.command}</pre>
  }
  const diff = toolDiff(name, input)
  if (diff) return <DiffView lines={diff} />
  return <pre className={styles.output}>{JSON.stringify(input, null, 2)}</pre>
}

export const ToolCard = memo(function ToolCard({
  block,
  result,
  state,
  cwd,
  subagentSteps,
}: {
  block: ChatToolBlock
  result: ChatToolResult | undefined
  state: ToolState
  cwd: string
  /** Tool calls a Task subagent has made so far. */
  subagentSteps?: number
}) {
  const t = useT()
  const summary = summarizeTool(block.name, block.input, cwd)
  const diff = useMemo(() => toolDiff(block.name, block.input), [block.name, block.input])
  const stats = diff && block.name !== 'Write' ? diffStats(diff) : null
  const isTodo = block.name === 'TodoWrite'
  const [open, setOpen] = useState(false)

  return (
    <div className={styles.tool} data-state={state}>
      <button
        type="button"
        className={styles.toolHeader}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        <span className={styles.toolDot} aria-hidden />
        <span className={styles.toolName}>{summary.label}</span>
        {summary.target ? (
          <span className={summary.mono ? styles.toolTargetMono : styles.toolTarget}>
            {summary.target}
          </span>
        ) : null}
        {stats ? (
          <span className={styles.toolStats}>
            <span className={styles.statAdd}>+{stats.added}</span>
            <span className={styles.statRemove}>−{stats.removed}</span>
          </span>
        ) : null}
        {subagentSteps ? (
          <span className={styles.toolMeta}>
            {t('claudeChat.subagentSteps', { count: subagentSteps })}
          </span>
        ) : null}
        {state === 'waiting' ? (
          <span className={styles.toolMetaWaiting}>{t('claudeChat.toolWaiting')}</span>
        ) : state === 'running' ? (
          <span className={styles.toolMeta}>{t('claudeChat.toolRunning')}</span>
        ) : state === 'error' ? (
          <span className={styles.toolMetaError}>{t('claudeChat.toolFailed')}</span>
        ) : null}
        <ChevronRight size={12} className={styles.toolChevron} data-open={open} />
      </button>
      {isTodo ? <TodoList input={block.input} /> : null}
      {open ? (
        <div className={styles.toolBody}>
          {!isTodo ? <InputView name={block.name} input={block.input} /> : null}
          {result ? <OutputView text={result.content} isError={result.isError} /> : null}
        </div>
      ) : state === 'error' && result ? (
        <div className={styles.toolBody}>
          <OutputView text={result.content} isError />
        </div>
      ) : null}
    </div>
  )
})
