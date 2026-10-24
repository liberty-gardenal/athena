import { ArrowDown, ChevronRight, RefreshCw, TriangleAlert } from 'lucide-react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  type ChatAssistantItem,
  type ChatImage,
  type ChatItem,
  type ChatNoticeItem,
  type ChatPermissionRequest,
  type ChatState,
  latestTodos,
  modelFromArgs,
  type PermissionDecision,
  permissionModeFromArgs,
} from '../../lib/claudeChat/protocol'
import { useT } from '../../lib/i18n'
import { CLAUDE_NOT_FOUND } from '../../lib/tauri/claudeChat'
import type { SubTab, Theme } from '../../lib/types'
import {
  type ChatEntry,
  type ChatStartOptions,
  installClaudeChatPruning,
  useClaudeChatStore,
} from '../../stores/claudeChatStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { AgentIcon } from '../icons/AgentIcons'
import { ChatMarkdown, CopyButton } from './ChatMarkdown'
import styles from './ClaudeChatView.module.css'
import { Composer, type ComposerMode } from './Composer'
import { PermissionPrompt } from './PermissionPrompt'
import { ToolCard, type ToolState } from './ToolCard'

const STICK_THRESHOLD_PX = 80

installClaudeChatPruning()

export type ClaudeChatViewProps = {
  projectId: string
  terminalId: string
  tab: SubTab
  cwd: string
  extraArgs: string[]
  terminalTheme: Theme
  onTurnComplete: () => void
}

function ThinkingBlock({ text, live }: { text: string; live: boolean }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  if (!text.trim()) return null
  return (
    <div className={styles.thinking}>
      <button
        type="button"
        className={styles.thinkingToggle}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        <ChevronRight size={12} className={styles.toolChevron} data-open={open} />
        <span className={live ? styles.shimmer : undefined}>
          {live ? t('claudeChat.thinking') : t('claudeChat.thought')}
        </span>
      </button>
      {open ? <div className={styles.thinkingText}>{text}</div> : null}
    </div>
  )
}

function Notice({ item }: { item: ChatNoticeItem }) {
  const t = useT()
  let text = item.text
  if (item.code === 'interrupted') text = t('claudeChat.interrupted')
  else if (item.code === 'compacted') text = t('claudeChat.compacted')
  else if (item.code === 'apiRetry') text = t('claudeChat.apiRetry', { error: item.text })
  else if (item.code === 'exited') {
    text =
      item.text && item.text !== '0'
        ? t('claudeChat.exitedCode', { code: item.text })
        : t('claudeChat.exited')
  }
  if (item.code === 'command') {
    return <pre className={styles.commandOutput}>{text}</pre>
  }
  return (
    <div className={styles.notice} data-tone={item.tone}>
      {text}
    </div>
  )
}

function UserMessage({ text, images }: { text: string; images: ChatImage[] }) {
  return (
    <div className={styles.user}>
      {images.length ? (
        <div className={styles.userImages}>
          {images.map((image, index) => (
            <img key={index} src={`data:${image.mediaType};base64,${image.data}`} alt="" />
          ))}
        </div>
      ) : null}
      {text ? <div className={styles.userText}>{text}</div> : null}
      {text ? <CopyButton text={text} className={styles.userCopy} /> : null}
    </div>
  )
}

const AssistantMessage = memo(function AssistantMessage({
  item,
  toolResults,
  busy,
  awaiting,
  cwd,
  subagentSteps,
}: {
  item: ChatAssistantItem
  toolResults: ChatState['toolResults']
  busy: boolean
  /** Tool call ids paused on a permission prompt; joined into a string so memo can compare it. */
  awaiting: string
  cwd: string
  subagentSteps: Record<string, number>
}) {
  return (
    <div className={styles.assistant}>
      {item.blocks.map((block, index) => {
        if (!block) return null
        const live = item.streaming && index === item.blocks.length - 1
        if (block.type === 'text') {
          return block.text.trim() ? <ChatMarkdown key={index} content={block.text} /> : null
        }
        if (block.type === 'thinking') {
          return <ThinkingBlock key={index} text={block.text} live={live} />
        }
        const result = toolResults[block.id]
        const state: ToolState = result
          ? result.isError
            ? 'error'
            : 'done'
          : awaiting.split(' ').includes(block.id)
            ? 'waiting'
            : busy
              ? 'running'
              : 'stopped'
        return (
          <ToolCard
            key={block.id || index}
            block={block}
            result={result}
            state={state}
            cwd={cwd}
            subagentSteps={subagentSteps[block.id]}
          />
        )
      })}
    </div>
  )
})

function TodoStrip({ items }: { items: ChatItem[] }) {
  const t = useT()
  const todos = useMemo(() => latestTodos(items), [items])
  const [open, setOpen] = useState(false)
  if (!todos.length || todos.every((todo) => todo.status === 'completed')) return null
  const done = todos.filter((todo) => todo.status === 'completed').length
  const current = todos.find((todo) => todo.status === 'in_progress')
  return (
    <div className={styles.todoStrip}>
      <button
        type="button"
        className={styles.todoToggle}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        <ChevronRight size={12} className={styles.toolChevron} data-open={open} />
        <span className={styles.todoProgress}>
          {t('claudeChat.todosProgress', { done, total: todos.length })}
        </span>
        {current ? (
          <span className={styles.todoCurrent}>{current.activeForm || current.content}</span>
        ) : null}
      </button>
      {open ? (
        <ul className={styles.todoList}>
          {todos.map((todo, index) => (
            <li key={index} className={styles.todoItem} data-status={todo.status}>
              <span className={styles.todoBox} aria-hidden />
              <span>{todo.content}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function StartFailure({ chat, onRetry }: { chat: ChatEntry; onRetry: () => void }) {
  const t = useT()
  const notFound = chat.error?.includes(CLAUDE_NOT_FOUND)
  return (
    <div className={styles.failure}>
      <TriangleAlert size={20} />
      <div className={styles.failureTitle}>
        {notFound ? t('claudeChat.notFoundTitle') : t('claudeChat.errorTitle')}
      </div>
      <p className={styles.failureBody}>{notFound ? t('claudeChat.notFoundBody') : chat.error}</p>
      {!notFound && chat.log.length ? (
        <pre className={styles.output}>{chat.log.slice(-8).join('\n')}</pre>
      ) : null}
      <button type="button" className={styles.secondaryButton} onClick={onRetry}>
        <RefreshCw size={12} />
        {t('claudeChat.retry')}
      </button>
    </div>
  )
}

export const ClaudeChatView = memo(function ClaudeChatView({
  projectId,
  terminalId,
  tab,
  cwd,
  extraArgs,
  terminalTheme,
  onTurnComplete,
}: ClaudeChatViewProps) {
  const t = useT()
  const chat = useClaudeChatStore((s) => s.chats[tab.id])
  const ensure = useClaudeChatStore((s) => s.ensure)
  const dispose = useClaudeChatStore((s) => s.dispose)
  const restart = useClaudeChatStore((s) => s.restart)
  const send = useClaudeChatStore((s) => s.send)
  const respond = useClaudeChatStore((s) => s.respond)
  const interrupt = useClaudeChatStore((s) => s.interrupt)
  const setModel = useClaudeChatStore((s) => s.setModel)
  const setPermissionMode = useClaudeChatStore((s) => s.setPermissionMode)
  const setSubTabSessionId = useProjectsStore((s) => s.setSubTabSessionId)
  const setSubTabChatSettings = useProjectsStore((s) => s.setSubTabChatSettings)
  const setSubTabInitialInput = useProjectsStore((s) => s.setSubTabInitialInput)

  const completeRef = useRef(onTurnComplete)
  completeRef.current = onTurnComplete

  const optionsFor = (sessionId: string | undefined): ChatStartOptions => ({
    cwd,
    sessionId,
    model: tab.chat?.model ?? modelFromArgs(tab.extraArgs) ?? undefined,
    permissionMode: tab.chat?.permissionMode ?? permissionModeFromArgs(tab.extraArgs) ?? undefined,
    extraArgs,
    onSessionId: (id) => setSubTabSessionId(projectId, terminalId, tab.id, id),
    onTurnComplete: () => completeRef.current(),
    onSettingsChange: (settings) => setSubTabChatSettings(projectId, terminalId, tab.id, settings),
  })
  const optionsRef = useRef(optionsFor)
  optionsRef.current = optionsFor

  // Started once per tab; the process then outlives this view (switching tabs or panes keeps it).
  useEffect(() => {
    void ensure(tab.id, optionsRef.current(tab.sessionId))
    // Only the tab identity starts the chat; the session effect below handles a new conversation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, ensure])

  // Recent chats or a handoff can point this tab at another conversation.
  useEffect(() => {
    const current = useClaudeChatStore.getState().chats[tab.id]
    if (!tab.sessionId || !current?.sessionId || current.sessionId === tab.sessionId) return
    const sessionId = tab.sessionId
    void dispose(tab.id).then(() => ensure(tab.id, optionsRef.current(sessionId)))
  }, [tab.sessionId, tab.id, dispose, ensure])

  // A handoff or scheduled prompt waits in `initialInput` until the session can take it.
  useEffect(() => {
    if (!tab.initialInput || !chat || chat.status === 'error') return
    send(tab.id, tab.initialInput)
    setSubTabInitialInput(projectId, terminalId, tab.id, undefined)
  }, [tab.initialInput, tab.id, chat, send, setSubTabInitialInput, projectId, terminalId])

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stuckRef = useRef(true)
  const [stuck, setStuck] = useState(true)
  const items = chat?.items
  const pending = chat?.pending

  useLayoutEffect(() => {
    const node = scrollRef.current
    if (node && stuckRef.current) node.scrollTop = node.scrollHeight
  }, [items, pending, chat?.busy])

  const onScroll = useCallback(() => {
    const node = scrollRef.current
    if (!node) return
    const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < STICK_THRESHOLD_PX
    stuckRef.current = atBottom
    setStuck(atBottom)
  }, [])

  const scrollToBottom = () => {
    const node = scrollRef.current
    if (!node) return
    stuckRef.current = true
    setStuck(true)
    node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' })
  }

  const subagentSteps = useMemo(() => {
    const steps: Record<string, number> = {}
    for (const item of items ?? []) {
      if (item.kind !== 'assistant' || !item.parentToolUseId) continue
      const calls = item.blocks.filter((block) => block?.type === 'tool_use').length
      steps[item.parentToolUseId] = (steps[item.parentToolUseId] ?? 0) + calls
    }
    return steps
  }, [items])

  const modes = useMemo<ComposerMode[]>(() => {
    const autoAvailable = chat?.models.some((model) => model.supportsAutoMode) ?? false
    return [
      'default',
      'acceptEdits',
      'plan',
      ...(autoAvailable ? (['auto'] as const) : []),
      'bypassPermissions',
    ]
  }, [chat?.models])

  const onSend = useCallback(
    (text: string, images: ChatImage[]) => {
      stuckRef.current = true
      setStuck(true)
      const status = useClaudeChatStore.getState().chats[tab.id]?.status
      send(tab.id, text, images)
      if (status === 'exited' || status === 'idle') void restart(tab.id)
    },
    [restart, send, tab.id],
  )

  const onDecide = useCallback(
    (request: ChatPermissionRequest, decision: PermissionDecision, mode?: string) => {
      if (mode) setPermissionMode(tab.id, mode)
      respond(tab.id, request, decision)
    },
    [respond, setPermissionMode, tab.id],
  )

  if (!chat) {
    return <div className={styles.root} />
  }

  const awaiting = chat.pending.map((request) => request.toolUseId ?? '').join(' ')
  const visible = chat.items.filter((item) => item.kind !== 'assistant' || !item.parentToolUseId)
  const lastAssistant = [...visible].reverse().find((item) => item.kind === 'assistant') as
    ChatAssistantItem | undefined
  const streamingText = Boolean(
    lastAssistant?.streaming &&
    lastAssistant.blocks.some((block) => block?.type === 'text' && block.text.trim()),
  )
  const showWorking = chat.busy && chat.pending.length === 0 && !streamingText
  const folder =
    cwd
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .pop() || cwd

  return (
    <div className={styles.root}>
      <div className={styles.scroll} ref={scrollRef} onScroll={onScroll}>
        <div className={styles.thread}>
          {chat.status === 'error' ? (
            <StartFailure chat={chat} onRetry={() => void restart(tab.id)} />
          ) : visible.length === 0 ? (
            <div className={styles.empty}>
              <AgentIcon type="claude" size={40} theme={terminalTheme} />
              <div className={styles.emptyTitle}>{t('claudeChat.emptyTitle')}</div>
              <div className={styles.emptyHint}>
                {chat.status === 'starting'
                  ? t('claudeChat.starting')
                  : t('claudeChat.emptyHint', { folder })}
              </div>
              {chat.account?.subscriptionType ? (
                <div className={styles.emptyAccount}>
                  {chat.account.subscriptionType}
                  {chat.account.email ? ` · ${chat.account.email}` : ''}
                </div>
              ) : null}
            </div>
          ) : (
            visible.map((item) => {
              switch (item.kind) {
                case 'user':
                  return <UserMessage key={item.id} text={item.text} images={item.images} />
                case 'assistant':
                  return (
                    <AssistantMessage
                      key={item.id}
                      item={item}
                      toolResults={chat.toolResults}
                      busy={chat.busy}
                      awaiting={awaiting}
                      cwd={cwd}
                      subagentSteps={subagentSteps}
                    />
                  )
                case 'notice':
                  return <Notice key={item.id} item={item} />
                case 'result':
                  return item.isError ? (
                    <div key={item.id} className={styles.notice} data-tone="error">
                      {item.text || t('claudeChat.turnFailed')}
                    </div>
                  ) : null
                default:
                  return null
              }
            })
          )}
          {showWorking ? (
            <div className={styles.working}>
              <span className={styles.workingDot} aria-hidden />
              <span className={styles.shimmer}>{t('claudeChat.working')}</span>
            </div>
          ) : null}
        </div>
      </div>

      {!stuck ? (
        <button
          type="button"
          className={styles.jumpButton}
          onClick={scrollToBottom}
          aria-label={t('claudeChat.jumpToLatest')}
          title={t('claudeChat.jumpToLatest')}
        >
          <ArrowDown size={14} />
        </button>
      ) : null}

      <div className={styles.dock}>
        <div className={styles.dockInner}>
          <TodoStrip items={chat.items} />
          {chat.pending.map((request) => (
            <PermissionPrompt
              key={request.requestId}
              request={request}
              cwd={cwd}
              onDecide={(decision, mode) => onDecide(request, decision, mode)}
            />
          ))}
          <Composer
            busy={chat.busy}
            disabled={chat.status === 'error'}
            models={chat.models}
            model={chat.modelChoice}
            mode={chat.permissionMode}
            modes={modes}
            commands={chat.commands}
            contextTokens={chat.contextTokens}
            focusToken={0}
            onSend={onSend}
            onStop={() => interrupt(tab.id)}
            onModelChange={(model) => setModel(tab.id, model)}
            onModeChange={(mode) => setPermissionMode(tab.id, mode)}
          />
        </div>
      </div>
    </div>
  )
})
