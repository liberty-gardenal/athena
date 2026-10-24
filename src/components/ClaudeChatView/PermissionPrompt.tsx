import { ShieldQuestion } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'

import type { ChatPermissionRequest, PermissionDecision } from '../../lib/claudeChat/protocol'
import { useT } from '../../lib/i18n'
import { ChatMarkdown } from './ChatMarkdown'
import styles from './ClaudeChatView.module.css'
import { summarizeTool, toolDiff } from './toolSummary'

/** What Claude is told when a call is refused without feedback. Sent to the model, so English. */
const DENIED_MESSAGE = 'The user declined this tool call. Ask how they would like to proceed.'
const KEEP_PLANNING_MESSAGE = 'The user wants to keep planning. Revise the plan before coding.'

type Props = {
  request: ChatPermissionRequest
  cwd: string
  onDecide: (decision: PermissionDecision, mode?: string) => void
}

function ToolPermission({ request, cwd, onDecide }: Props) {
  const t = useT()
  const [feedback, setFeedback] = useState('')
  const allowRef = useRef<HTMLButtonElement | null>(null)
  const summary = summarizeTool(request.toolName, request.input, cwd)
  const diff = toolDiff(request.toolName, request.input)
  const command = request.toolName === 'Bash' ? String(request.input.command ?? '') : ''
  const sessionMode = request.suggestions.find((s) => s.type === 'setMode')?.mode
  const ruleSuggestions = request.suggestions.filter((s) => s.type !== 'setMode')

  useEffect(() => {
    allowRef.current?.focus({ preventScroll: true })
  }, [request.requestId])

  const deny = () => onDecide({ behavior: 'deny', message: feedback.trim() || DENIED_MESSAGE })

  return (
    <div
      className={styles.prompt}
      role="alertdialog"
      aria-label={t('claudeChat.permission.title', { tool: summary.label })}
    >
      <div className={styles.promptTitle}>
        <ShieldQuestion size={14} />
        <span>
          {t('claudeChat.permission.title', { tool: request.displayName || summary.label })}
        </span>
      </div>
      {request.decisionReason ? (
        <p className={styles.promptReason}>{request.decisionReason}</p>
      ) : null}
      {command ? (
        <pre className={styles.command}>{command}</pre>
      ) : diff ? (
        <div className={styles.promptPreview}>
          <div className={styles.toolTargetMono}>{summary.target}</div>
          <pre className={styles.output}>
            {diff
              .slice(0, 24)
              .map(
                (line) =>
                  `${line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '} ${line.text}`,
              )
              .join('\n')}
          </pre>
        </div>
      ) : summary.target ? (
        <div className={styles.toolTargetMono}>{summary.target}</div>
      ) : null}
      {request.description && request.description !== summary.target ? (
        <p className={styles.promptReason}>{request.description}</p>
      ) : null}
      <input
        className={styles.promptInput}
        value={feedback}
        onChange={(event) => setFeedback(event.target.value)}
        placeholder={t('claudeChat.permission.feedback')}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            deny()
          }
        }}
      />
      <div className={styles.promptActions}>
        <button
          ref={allowRef}
          type="button"
          className={styles.primaryButton}
          onClick={() => onDecide({ behavior: 'allow' })}
        >
          {t('claudeChat.permission.allow')}
        </button>
        {sessionMode ? (
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() =>
              onDecide(
                {
                  behavior: 'allow',
                  updatedPermissions: request.suggestions.filter((s) => s.type === 'setMode'),
                },
                sessionMode,
              )
            }
          >
            {t('claudeChat.permission.allowEdits')}
          </button>
        ) : null}
        {ruleSuggestions.length ? (
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => onDecide({ behavior: 'allow', updatedPermissions: ruleSuggestions })}
          >
            {t('claudeChat.permission.allowAlways')}
          </button>
        ) : null}
        <button type="button" className={styles.ghostButton} onClick={deny}>
          {t('claudeChat.permission.deny')}
        </button>
      </div>
    </div>
  )
}

function PlanApproval({ request, onDecide }: Props) {
  const t = useT()
  const plan = String(request.input.plan ?? '')
  const [feedback, setFeedback] = useState('')
  return (
    <div className={styles.prompt} role="alertdialog" aria-label={t('claudeChat.plan.title')}>
      <div className={styles.promptTitle}>
        <span>{t('claudeChat.plan.title')}</span>
      </div>
      {plan ? (
        <div className={styles.planBody}>
          <ChatMarkdown content={plan} />
        </div>
      ) : null}
      <input
        className={styles.promptInput}
        value={feedback}
        onChange={(event) => setFeedback(event.target.value)}
        placeholder={t('claudeChat.plan.feedback')}
      />
      <div className={styles.promptActions}>
        <button
          type="button"
          className={styles.primaryButton}
          onClick={() => onDecide({ behavior: 'allow' }, 'acceptEdits')}
        >
          {t('claudeChat.plan.approveAuto')}
        </button>
        <button
          type="button"
          className={styles.secondaryButton}
          onClick={() => onDecide({ behavior: 'allow' }, 'default')}
        >
          {t('claudeChat.plan.approveManual')}
        </button>
        <button
          type="button"
          className={styles.ghostButton}
          onClick={() =>
            onDecide({ behavior: 'deny', message: feedback.trim() || KEEP_PLANNING_MESSAGE })
          }
        >
          {t('claudeChat.plan.keepPlanning')}
        </button>
      </div>
    </div>
  )
}

type Question = {
  question: string
  header?: string
  multiSelect?: boolean
  options: { label: string; description?: string }[]
}

function readQuestions(input: Record<string, unknown>): Question[] {
  if (!Array.isArray(input.questions)) return []
  return input.questions
    .filter((q): q is Record<string, unknown> => typeof q === 'object' && q !== null)
    .map((q) => ({
      question: String(q.question ?? ''),
      header: typeof q.header === 'string' ? q.header : undefined,
      multiSelect: q.multiSelect === true,
      options: Array.isArray(q.options)
        ? q.options
            .filter((o): o is Record<string, unknown> => typeof o === 'object' && o !== null)
            .map((o) => ({
              label: String(o.label ?? ''),
              description: typeof o.description === 'string' ? o.description : undefined,
            }))
        : [],
    }))
}

function QuestionPrompt({ request, onDecide }: Props) {
  const t = useT()
  const questions = useMemo(() => readQuestions(request.input), [request.input])
  const [picked, setPicked] = useState<Record<string, string[]>>({})
  const [other, setOther] = useState<Record<string, string>>({})

  const toggle = (question: Question, label: string) =>
    setPicked((current) => {
      const chosen = current[question.question] ?? []
      if (!question.multiSelect) return { ...current, [question.question]: [label] }
      return {
        ...current,
        [question.question]: chosen.includes(label)
          ? chosen.filter((l) => l !== label)
          : [...chosen, label],
      }
    })

  const answers = Object.fromEntries(
    questions.map((q) => {
      const chosen = (picked[q.question] ?? []).map((label) =>
        label === '\u0000other' ? (other[q.question] ?? '').trim() : label,
      )
      return [q.question, chosen.filter(Boolean).join(', ')]
    }),
  )
  const complete = questions.every((q) => answers[q.question])

  return (
    <div className={styles.prompt} role="dialog" aria-label={t('claudeChat.question.title')}>
      {questions.map((q) => (
        <div key={q.question} className={styles.question}>
          {q.header ? <span className={styles.questionHeader}>{q.header}</span> : null}
          <div className={styles.questionText}>{q.question}</div>
          <div className={styles.options}>
            {[...q.options, { label: '\u0000other', description: undefined }].map((option) => {
              const selected = (picked[q.question] ?? []).includes(option.label)
              const isOther = option.label === '\u0000other'
              return (
                <button
                  key={option.label}
                  type="button"
                  className={styles.option}
                  data-selected={selected}
                  onClick={() => toggle(q, option.label)}
                >
                  <span className={styles.optionLabel}>
                    {isOther ? t('claudeChat.question.other') : option.label}
                  </span>
                  {option.description ? (
                    <span className={styles.optionDescription}>{option.description}</span>
                  ) : null}
                </button>
              )
            })}
          </div>
          {(picked[q.question] ?? []).includes('\u0000other') ? (
            <input
              className={styles.promptInput}
              autoFocus
              value={other[q.question] ?? ''}
              onChange={(event) => setOther({ ...other, [q.question]: event.target.value })}
              placeholder={t('claudeChat.question.otherPlaceholder')}
            />
          ) : null}
        </div>
      ))}
      <div className={styles.promptActions}>
        <button
          type="button"
          className={styles.primaryButton}
          disabled={!complete}
          onClick={() =>
            onDecide({
              behavior: 'allow',
              updatedInput: { ...request.input, questions: request.input.questions, answers },
            })
          }
        >
          {t('claudeChat.question.submit')}
        </button>
        <button
          type="button"
          className={styles.ghostButton}
          onClick={() => onDecide({ behavior: 'deny', message: DENIED_MESSAGE })}
        >
          {t('claudeChat.question.skip')}
        </button>
      </div>
    </div>
  )
}

export function PermissionPrompt(props: Props) {
  if (props.request.toolName === 'ExitPlanMode') return <PlanApproval {...props} />
  if (props.request.toolName === 'AskUserQuestion') return <QuestionPrompt {...props} />
  return <ToolPermission {...props} />
}
