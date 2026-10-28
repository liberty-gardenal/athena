import { ChevronRight } from 'lucide-react'
import { memo, useMemo, useState } from 'react'

import type { ChatToolBlock, ChatToolResult } from '../../lib/claudeChat/protocol'
import { useT } from '../../lib/i18n'
import styles from './ClaudeChatView.module.css'
import { ImageStrip } from './ImageViewer'
import { type DiffLine, diffStats, summarizeTool, toolDiff } from './toolSummary'

const PREVIEW_LINES = 14
/** Output lines a collapsed IN/OUT box shows, like the IDE extensions. */
const PEEK_LINES = 4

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

/** The extensions' IN/OUT box: one line of input and a peek at the output until it is opened. */
function IoBox({
  input,
  output,
  isError,
  open,
  onToggle,
}: {
  input: string
  output: string | null
  isError: boolean
  open: boolean
  onToggle: () => void
}) {
  const t = useT()
  const lines = useMemo(() => (output ? output.replace(/\n+$/, '').split('\n') : []), [output])
  const peek = open ? lines : lines.slice(0, PEEK_LINES)
  const hidden = lines.length - peek.length
  return (
    <div
      className={styles.io}
      data-open={open}
      role="button"
      tabIndex={0}
      aria-expanded={open}
      onClick={(event) => {
        // Selecting text inside an open box must not close it.
        if (open && window.getSelection()?.toString()) return
        event.stopPropagation()
        onToggle()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onToggle()
        }
      }}
    >
      <div className={styles.ioRow}>
        <span className={styles.ioLabel}>{t('claudeChat.ioIn')}</span>
        <pre className={styles.ioIn}>{input}</pre>
      </div>
      {output?.trim() ? (
        <div className={styles.ioRow} data-out>
          <span className={styles.ioLabel} data-error={isError}>
            {t('claudeChat.ioOut')}
          </span>
          <div className={styles.ioOutWrap}>
            <pre className={styles.ioOut} data-error={isError}>
              {peek.join('\n')}
            </pre>
            {hidden > 0 ? (
              <span className={styles.ioMore}>{t('claudeChat.showMore', { count: hidden })}</span>
            ) : null}
          </div>
        </div>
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
  const command =
    block.name === 'Bash' && typeof block.input.command === 'string' ? block.input.command : null
  // Claude names each command; the row reads like the extensions: "Bash  Check the build".
  const description =
    command && typeof block.input.description === 'string' && block.input.description.trim()
      ? block.input.description.trim()
      : null
  const [open, setOpen] = useState(false)

  return (
    <div className={styles.tool} data-state={state}>
      <button
        type="button"
        className={styles.toolHeader}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        <span className={styles.toolName}>{summary.label}</span>
        {description ? (
          <span className={styles.toolTarget}>{description}</span>
        ) : summary.target && command === null ? (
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
        {command ? null : (
          <ChevronRight size={12} className={styles.toolChevron} data-open={open} />
        )}
      </button>
      {isTodo ? <TodoList input={block.input} /> : null}
      {result?.images?.length ? <ImageStrip images={result.images} /> : null}
      {command !== null ? (
        <IoBox
          input={command}
          output={result?.content ?? null}
          isError={result?.isError ?? false}
          open={open}
          onToggle={() => setOpen(!open)}
        />
      ) : open ? (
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
