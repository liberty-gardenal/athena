import { ArrowDown, ChevronRight, RefreshCw, TriangleAlert } from 'lucide-react'
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import {
  CHAT_CONVERSATION_EVENT,
  type ChatConversationDetail,
} from '../../lib/claudeChat/conversationEvents'
import { splitImageTokens } from '../../lib/claudeChat/imageTokens'
import {
  type ChatAssistantItem,
  type ChatImage,
  type ChatItem,
  type ChatNoticeItem,
  type ChatPermissionRequest,
  type ChatState,
  contextUsage,
  latestTodos,
  modelFromArgs,
  type PermissionDecision,
  permissionModeFromArgs,
} from '../../lib/claudeChat/protocol'
import { chromeCommandRest } from '../../lib/claudeChat/chrome'
import { installCousinBridge } from '../../lib/cousinBridge'
import { isLinkableCousin } from '../../lib/cousinLink'
import { type MessageKey, useT } from '../../lib/i18n'
import {
  AGY_NOT_FOUND,
  CLAUDE_NOT_FOUND,
  CODEX_NOT_FOUND,
  GROK_NOT_FOUND,
  HERMES_NOT_FOUND,
  KIMI_NOT_FOUND,
} from '../../lib/tauri/claudeChat'
import type { SubTab, Theme } from '../../lib/types'
import { ensureClaudeAccounts, useClaudeAccountsStore } from '../../stores/claudeAccountsStore'
import {
  autoCompactShare,
  CHAT_AGENT_NAMES,
  CHAT_AGENTS,
  type ChatAgent,
  type ChatEntry,
  type ChatStartOptions,
  installClaudeChatPruning,
  useClaudeChatStore,
} from '../../stores/claudeChatStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { HermesHero } from '../HermesAssistant/HermesHero'
import { AgentIcon } from '../icons/AgentIcons'
import { AgentStrip } from './AgentMap'
import { collectChatImages, OpenImageContext } from './chatImages'
import { ChatMarkdown, CopyButton } from './ChatMarkdown'
import { ChatMediaContext } from './chatMediaContext'
import { McpList, type PaletteSection } from './ChatMenus'
import { modesFor } from './chatModes'
import { ChatVideos } from './ChatVideos'
import styles from './ClaudeChatView.module.css'
import { Composer, type ComposerMode } from './Composer'
import { ConversationBar } from './ConversationBar'
import { AgentLauncher } from './AgentLauncher'
import { KanbanButton } from './KanbanBoard'
import { CousinLinkChip, CousinTasks, SendToClaudeChip } from './CousinLink'
import { ImageStrip, ImageViewer } from './ImageViewer'
import { McpServersPanel } from './McpServersPanel'
import { PermissionPrompt } from './PermissionPrompt'
import { ToolCard, type ToolState } from './ToolCard'
import { UsageBanner } from './UsageBanner'

const STICK_THRESHOLD_PX = 80

installClaudeChatPruning()
installCousinBridge()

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
  // Timed only while watched live; a thought replayed from history has no duration.
  const startedAt = useRef(live ? Date.now() : null)
  const [seconds, setSeconds] = useState<number | null>(null)
  useEffect(() => {
    if (!live && startedAt.current !== null && seconds === null) {
      setSeconds(Math.max(1, Math.round((Date.now() - startedAt.current) / 1000)))
    }
  }, [live, seconds])
  if (!text.trim()) return null
  return (
    <div className={styles.thinking}>
      <button
        type="button"
        className={styles.thinkingToggle}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        <span className={live ? styles.shimmer : undefined}>
          {live
            ? t('claudeChat.thinking')
            : seconds !== null
              ? t('claudeChat.thoughtFor', { seconds: String(seconds) })
              : t('claudeChat.thought')}
        </span>
        <ChevronRight size={12} className={styles.toolChevron} data-open={open} />
      </button>
      {open ? <div className={styles.thinkingText}>{text}</div> : null}
    </div>
  )
}

/** Claude Code's spinner: the star grows and shrinks through these glyphs. */
/** Items a conversation shows at once; older ones come back a window at a time. */
const HISTORY_WINDOW = 80

const SPINNER_GLYPHS = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢']

function WorkingIndicator() {
  const t = useT()
  const [frame, setFrame] = useState(0)
  const [startedAt] = useState(() => Date.now())
  const [elapsed, setElapsed] = useState(0)
  // One verb per turn, as in the CLI.
  const [verb] = useState(() => {
    const verbs = t('claudeChat.workingVerbs').split('|')
    return verbs[Math.floor(Math.random() * verbs.length)] ?? t('claudeChat.working')
  })
  useEffect(() => {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const spin = reduced
      ? undefined
      : window.setInterval(() => setFrame((n) => (n + 1) % SPINNER_GLYPHS.length), 120)
    const clock = window.setInterval(
      () => setElapsed(Math.floor((Date.now() - startedAt) / 1000)),
      1000,
    )
    return () => {
      window.clearInterval(spin)
      window.clearInterval(clock)
    }
  }, [startedAt])
  return (
    <div className={styles.working} role="status">
      <span className={styles.workingGlyph} aria-hidden>
        {SPINNER_GLYPHS[frame]}
      </span>
      <span className={styles.workingVerb}>{verb}…</span>
      {elapsed >= 3 ? (
        <span className={styles.workingMeta}>
          {t('claudeChat.workingElapsed', { seconds: String(elapsed) })}
        </span>
      ) : null}
    </div>
  )
}

function Notice({ item, agentName }: { item: ChatNoticeItem; agentName: string }) {
  const t = useT()
  let text = item.text
  if (item.code === 'interrupted') text = t('claudeChat.interrupted')
  else if (item.code === 'reconnecting') text = t('claudeChat.reconnecting', { agent: agentName })
  else if (item.code === 'compacted') text = t('claudeChat.compacted')
  else if (item.code === 'cousinTask')
    text = t('claudeChat.cousinTaskNotice', {
      mode: t(item.text === 'write' ? 'claudeChat.cousinModeWrite' : 'claudeChat.cousinModeRead'),
    })
  else if (item.code === 'apiRetry') text = t('claudeChat.apiRetry', { error: item.text })
  else if (item.code === 'autoCompact')
    text = t('claudeChat.autoCompacting', { percent: item.text })
  else if (item.code === 'exited') {
    text =
      item.text && item.text !== '0'
        ? t('claudeChat.exitedCode', { code: item.text, agent: agentName })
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

/** A message's text with its image tokens as chips that open their image. */
function UserText({ text, images }: { text: string; images: ChatImage[] }) {
  const open = useContext(OpenImageContext)
  const pieces = splitImageTokens(text, images)
  return (
    <div className={styles.userText}>
      {pieces.map((piece, index) =>
        piece.kind === 'text' ? (
          piece.text
        ) : (
          <button
            key={index}
            type="button"
            className={styles.userToken}
            onClick={(event) => {
              event.stopPropagation()
              open(piece.image)
            }}
          >
            {piece.image.label}
          </button>
        ),
      )}
    </div>
  )
}

function UserMessage({ text, images }: { text: string; images: ChatImage[] }) {
  return (
    <div className={styles.user}>
      <ImageStrip images={images} className={styles.userImages} />
      {text ? <UserText text={text} images={images} /> : null}
      {text ? <ChatVideos text={text} /> : null}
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
          return block.text.trim() ? (
            <div key={index} className={styles.step} data-kind="text">
              <ChatMarkdown content={block.text} />
              {live ? null : <ChatVideos text={block.text} />}
            </div>
          ) : null
        }
        if (block.type === 'thinking') {
          return block.text.trim() ? (
            <div key={index} className={styles.step} data-kind="thinking">
              <ThinkingBlock text={block.text} live={live} />
            </div>
          ) : null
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
          <div key={block.id || index} className={styles.step} data-kind="tool" data-state={state}>
            <ToolCard
              block={block}
              result={result}
              state={state}
              cwd={cwd}
              subagentSteps={subagentSteps[block.id]}
            />
          </div>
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

/** Known start failures, matched by the code the backend puts in the error. */
const START_FAILURES: { code: string; title: MessageKey; body: MessageKey }[] = [
  { code: CLAUDE_NOT_FOUND, title: 'claudeChat.notFoundTitle', body: 'claudeChat.notFoundBody' },
  { code: AGY_NOT_FOUND, title: 'claudeChat.agyNotFoundTitle', body: 'claudeChat.agyNotFoundBody' },
  {
    code: GROK_NOT_FOUND,
    title: 'claudeChat.grokNotFoundTitle',
    body: 'claudeChat.grokNotFoundBody',
  },
  {
    code: KIMI_NOT_FOUND,
    title: 'claudeChat.kimiNotFoundTitle',
    body: 'claudeChat.kimiNotFoundBody',
  },
  {
    code: HERMES_NOT_FOUND,
    title: 'claudeChat.hermesNotFoundTitle',
    body: 'claudeChat.hermesNotFoundBody',
  },
  {
    code: CODEX_NOT_FOUND,
    title: 'claudeChat.codexNotFoundTitle',
    body: 'claudeChat.codexNotFoundBody',
  },
  // ACP agents answer an expired or missing login with this.
  {
    code: 'Authentication required',
    title: 'claudeChat.signInTitle',
    body: 'claudeChat.signInBody',
  },
  {
    code: 'Host key verification failed',
    title: 'claudeChat.hostKeyTitle',
    body: 'claudeChat.hostKeyBody',
  },
]

function StartFailure({ chat, onRetry }: { chat: ChatEntry; onRetry: () => void }) {
  const t = useT()
  const known = START_FAILURES.find((failure) => chat.error?.includes(failure.code))
  return (
    <div className={styles.failure}>
      <TriangleAlert size={20} />
      <div className={styles.failureTitle}>
        {known ? t(known.title) : t('claudeChat.errorTitle')}
      </div>
      <p className={styles.failureBody}>{known ? t(known.body) : chat.error}</p>
      {!known && chat.log.length ? (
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
  const setEffort = useClaudeChatStore((s) => s.setEffort)
  const compact = useClaudeChatStore((s) => s.compact)
  const autoCompactEnabled = useProjectsStore((s) => s.preferences.claudeChatAutoCompact ?? true)
  const masterOn = useProjectsStore((s) => s.preferences.claudeChatMaster ?? true)
  const setPreferences = useProjectsStore((s) => s.setPreferences)
  const mcpFeatureOn = useProjectsStore((s) => s.preferences.enabledFeatures.mcp !== false)
  const claudeAccounts = useClaudeAccountsStore((s) => s.accounts)
  const claudeAccountUsage = useClaudeAccountsStore((s) => s.usage)
  useEffect(() => {
    void ensureClaudeAccounts()
  }, [])
  const setSubTabSessionId = useProjectsStore((s) => s.setSubTabSessionId)
  const setSubTabChatSettings = useProjectsStore((s) => s.setSubTabChatSettings)
  const setSubTabInitialInput = useProjectsStore((s) => s.setSubTabInitialInput)

  // Claude speaks the chat protocol natively; Antigravity is translated and lacks a few of its
  // controls (live settings, /compact, accounts and usage).
  const agent: ChatAgent = (CHAT_AGENTS.includes(tab.type) ? tab.type : 'claude') as ChatAgent
  const native = agent === 'claude'
  const agentName = native ? undefined : CHAT_AGENT_NAMES[agent]
  const hermesHost = useProjectsStore((s) => s.preferences.hermesSshHost?.trim() || undefined)
  const hermesDir = useProjectsStore((s) => s.preferences.hermesRemoteDir?.trim() || undefined)

  const completeRef = useRef(onTurnComplete)
  completeRef.current = onTurnComplete

  const optionsFor = (sessionId: string | undefined): ChatStartOptions => ({
    agent,
    remoteHost: agent === 'hermes' ? hermesHost : undefined,
    remoteCwd: agent === 'hermes' ? hermesDir : undefined,
    hermesProfile: agent === 'hermes' ? tab.hermesProfile : undefined,
    cwd,
    sessionId,
    model: tab.chat?.model ?? modelFromArgs(tab.extraArgs) ?? undefined,
    permissionMode: tab.chat?.permissionMode ?? permissionModeFromArgs(tab.extraArgs) ?? undefined,
    effort: tab.chat?.effort,
    extraArgs,
    cousins: tab.cousins,
    chrome: tab.chrome,
    onSessionId: (id) => setSubTabSessionId(projectId, terminalId, tab.id, id),
    onTurnComplete: () => completeRef.current(),
    onSettingsChange: (settings) => setSubTabChatSettings(projectId, terminalId, tab.id, settings),
  })
  const optionsRef = useRef(optionsFor)
  optionsRef.current = optionsFor

  const cousinsFeature = useProjectsStore((s) => s.preferences.enabledFeatures.cousins)
  const kanbanFeature = useProjectsStore((s) => s.preferences.enabledFeatures.kanban)
  // A Codex or Antigravity chat linked to a Claude chat that still exists shows the tasks Claude
  // hands it.
  const linkedClaude = useProjectsStore((s) =>
    tab.cousinOf &&
    s.projects.some((p) => p.terminals.some((term) => term.tabs.some((x) => x.id === tab.cousinOf)))
      ? tab.cousinOf
      : null,
  )
  const setSubTabCousins = useProjectsStore((s) => s.setSubTabCousins)
  const changeCousins = useCallback(
    (cousins: string[]) => {
      setSubTabCousins(projectId, terminalId, tab.id, cousins)
      useClaudeChatStore.getState().setCousins(tab.id, cousins)
    },
    [projectId, terminalId, tab.id, setSubTabCousins],
  )
  const setSubTabChrome = useProjectsStore((s) => s.setSubTabChrome)
  const toggleChrome = useCallback(() => {
    const on = !tab.chrome
    setSubTabChrome(projectId, terminalId, tab.id, on)
    useClaudeChatStore.getState().setChrome(tab.id, on)
  }, [projectId, terminalId, tab.id, tab.chrome, setSubTabChrome])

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

  // A new conversation or a past one replaces this tab's process; the old session stays on disk
  // and can be reopened from the history.
  const switchConversation = useCallback(
    async (sessionId: string | undefined) => {
      setSubTabSessionId(projectId, terminalId, tab.id, sessionId)
      await dispose(tab.id)
      await ensure(tab.id, optionsRef.current(sessionId))
    },
    [setSubTabSessionId, projectId, terminalId, tab.id, dispose, ensure],
  )

  const [historyOpen, setHistoryOpen] = useState(false)
  const [mcpPanelOpen, setMcpPanelOpen] = useState(false)
  // Claude and Codex report their MCP servers and take commands for them.
  const mcpManaged = agent === 'claude' || agent === 'codex'

  const newConversation = useCallback(() => {
    if (useClaudeChatStore.getState().chats[tab.id]?.busy) return
    setHistoryOpen(false)
    void switchConversation(undefined)
  }, [switchConversation, tab.id])

  // A session already open in another chat tab is shown there instead of being opened twice.
  const openConversation = useCallback(
    (sessionId: string) => {
      const projects = useProjectsStore.getState()
      for (const project of projects.projects) {
        for (const terminal of project.terminals) {
          const holder = terminal.tabs.find(
            (item) => item.id !== tab.id && item.sessionId === sessionId,
          )
          if (!holder) continue
          if (terminal.activeTabId !== holder.id)
            projects.setActiveTab(project.id, terminal.id, holder.id)
          projects.revealTerminal(project.id, terminal.id)
          const ui = useUiStore.getState()
          ui.setActiveTerminal(project.id, terminal.id)
          ui.setActiveView('workspace')
          ui.requestPaneFocus(terminal.id)
          return
        }
      }
      void switchConversation(sessionId)
    },
    [switchConversation, tab.id],
  )

  useEffect(() => {
    const onRequest = (event: Event) => {
      const detail = (event as CustomEvent<ChatConversationDetail>).detail
      if (detail?.tabId !== tab.id) return
      if (detail.action === 'new') newConversation()
      else if (detail.action === 'mcp') setMcpPanelOpen(true)
      else if (agent === 'claude') setHistoryOpen(true)
    }
    window.addEventListener(CHAT_CONVERSATION_EVENT, onRequest)
    return () => window.removeEventListener(CHAT_CONVERSATION_EVENT, onRequest)
  }, [tab.id, newConversation, agent])

  const openElsewhereKey = useProjectsStore((s) =>
    historyOpen
      ? s.projects
          .flatMap((project) =>
            project.terminals.flatMap((terminal) =>
              terminal.tabs
                .filter((item) => item.id !== tab.id && item.sessionId)
                .map((item) => item.sessionId as string),
            ),
          )
          .join(' ')
      : '',
  )
  const openElsewhere = useMemo(
    () => new Set(openElsewhereKey.split(' ').filter(Boolean)),
    [openElsewhereKey],
  )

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
  // A long conversation renders only its recent part; "show earlier" reveals one more window.
  const [historyWindows, setHistoryWindows] = useState(1)
  const revealScrollRef = useRef<number | null>(null)
  useEffect(() => setHistoryWindows(1), [tab.id])
  useLayoutEffect(() => {
    // Keep what was on screen in place when older messages are inserted above it.
    const node = scrollRef.current
    if (node && revealScrollRef.current !== null) {
      node.scrollTop += node.scrollHeight - revealScrollRef.current
      revealScrollRef.current = null
    }
  }, [historyWindows])

  // A pointer held on the thread (dragging the scrollbar, selecting text) must not be pulled.
  const holdRef = useRef(false)

  useLayoutEffect(() => {
    const node = scrollRef.current
    if (node && stuckRef.current && !holdRef.current) node.scrollTop = node.scrollHeight
  }, [items, pending, chat?.busy])

  const onScroll = useCallback(() => {
    const node = scrollRef.current
    if (!node) return
    const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < STICK_THRESHOLD_PX
    // Only reaching the bottom sticks again; leaving it is decided by the wheel below as well.
    if (atBottom === stuckRef.current) return
    stuckRef.current = atBottom
    setStuck(atBottom)
  }, [])

  // Scrolling up is the person reading back: stop following at once, even a few pixels from the
  // end, or the next update throws them back down.
  const onWheel = useCallback((event: React.WheelEvent) => {
    const node = scrollRef.current
    if (event.deltaY < 0 && stuckRef.current && node && node.scrollHeight > node.clientHeight) {
      stuckRef.current = false
      setStuck(false)
    }
  }, [])

  const onPointerDown = useCallback(() => {
    holdRef.current = true
    const release = () => {
      holdRef.current = false
      window.removeEventListener('pointerup', release)
      window.removeEventListener('pointercancel', release)
    }
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', release)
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

  const mcpProblems = (chat?.mcpServers ?? []).filter(
    (server) => server.status === 'needs-auth' || server.status === 'failed',
  ).length
  const chatCommands = chat?.commands
  // `/mcp` opens the panel, so the `/` menu offers it even though the CLI does not list it.
  const composerCommands = useMemo(() => {
    const list = chatCommands ?? []
    if (!mcpManaged || list.some((command) => command.name === 'mcp')) return list
    return [{ name: 'mcp', description: t('claudeChat.mcpPanel.commandDescription') }, ...list]
  }, [chatCommands, mcpManaged, t])

  const modes = useMemo<ComposerMode[]>(
    () => modesFor(agent, chat?.models.some((model) => model.supportsAutoMode) ?? false),
    [chat?.models, agent],
  )

  const paletteSections = useCallback(
    (): PaletteSection[] => [
      {
        title: t('claudeChat.paletteSession'),
        actions: [
          {
            id: 'auto-compact',
            label: t('claudeChat.autoCompactToggle'),
            hint: autoCompactEnabled ? t('claudeChat.on') : t('claudeChat.off'),
            run: () => setPreferences({ claudeChatAutoCompact: !autoCompactEnabled }),
          },
          ...(native
            ? [
                {
                  id: 'master',
                  label: t('agentMap.masterToggle'),
                  hint: masterOn ? t('claudeChat.on') : t('claudeChat.off'),
                  run: () => useClaudeChatStore.getState().setMaster(!masterOn),
                },
              ]
            : []),
          {
            id: 'restart',
            label: t('claudeChat.restart'),
            run: () => void restart(tab.id),
          },
          {
            id: 'agent-accounts',
            label: t('claudeChat.manageAccounts'),
            run: () =>
              useUiStore.getState().openModal_('preferences', { category: 'agentAccounts' }),
          },
        ],
      },
      ...(native && claudeAccounts.filter((account) => account.loggedIn).length > 1
        ? [
            {
              title: t('claudeChat.paletteAccount'),
              actions: claudeAccounts
                .filter((account) => account.loggedIn)
                .map((account) => {
                  const used = claudeAccountUsage[account.id]?.five_hour.utilization
                  return {
                    id: `account:${account.id}`,
                    label:
                      account.label ||
                      account.email ||
                      t(
                        account.id === 'default' ? 'claudeAccounts.main' : 'claudeAccounts.unnamed',
                      ),
                    hint: account.active
                      ? '✓'
                      : used !== undefined
                        ? `5h ${Math.round(used)}%`
                        : undefined,
                    disabled: account.active,
                    run: () => void useClaudeAccountsStore.getState().setActive(account.id),
                  }
                }),
            },
          ]
        : []),
      {
        title: t('claudeChat.paletteMcp'),
        actions: [
          ...(mcpManaged
            ? [
                {
                  id: 'mcp-panel',
                  label: t('claudeChat.mcpPanel.title'),
                  hint: '/mcp',
                  run: () => setMcpPanelOpen(true),
                },
              ]
            : []),
          ...(mcpFeatureOn
            ? [
                {
                  id: 'mcp-manage',
                  label: t('claudeChat.mcpManage'),
                  run: () => {
                    setPreferences({ rightSidebarVisible: true })
                    useUiStore.getState().setRightSidebarMode('mcp')
                  },
                },
              ]
            : []),
        ],
        extra: <McpList servers={chat?.mcpServers ?? []} />,
      },
    ],
    [
      t,
      autoCompactEnabled,
      masterOn,
      native,
      setPreferences,
      restart,
      tab.id,
      mcpFeatureOn,
      chat?.mcpServers,
      claudeAccounts,
      claudeAccountUsage,
      mcpManaged,
    ],
  )

  const openMcpManager = useCallback(() => {
    setMcpPanelOpen(false)
    setPreferences({ rightSidebarVisible: true })
    useUiStore.getState().setRightSidebarMode('mcp')
  }, [setPreferences])

  const onSend = useCallback(
    (text: string, images: ChatImage[]) => {
      // Headless agents have no `/mcp`; here it opens the panel.
      if (mcpManaged && text.trim() === '/mcp' && images.length === 0) {
        setMcpPanelOpen(true)
        return
      }
      // `/chrome` is a terminal command; in the chat it turns the browser on for this
      // conversation and sends whatever came after it once the chat has restarted with it.
      const chromeRest = native ? chromeCommandRest(text) : null
      if (chromeRest !== null) {
        const busy = Boolean(useClaudeChatStore.getState().chats[tab.id]?.busy)
        const sendRest = () => {
          if (!chromeRest && images.length === 0) return
          stuckRef.current = true
          setStuck(true)
          send(tab.id, chromeRest, images)
        }
        if (tab.chrome) {
          sendRest()
          return
        }
        setSubTabChrome(projectId, terminalId, tab.id, true)
        useUiStore.getState().pushToast({
          title: t('claudeChat.chromeEnabled'),
          body: busy ? t('claudeChat.chromeEnabledBusy') : t('claudeChat.chromeOnHint'),
          agent: 'claude',
        })
        if (busy) useClaudeChatStore.getState().setChrome(tab.id, true)
        else void restart(tab.id, { chrome: true }).then(sendRest)
        return
      }
      stuckRef.current = true
      setStuck(true)
      const status = useClaudeChatStore.getState().chats[tab.id]?.status
      send(tab.id, text, images)
      if (status === 'exited' || status === 'idle') void restart(tab.id)
    },
    [
      mcpManaged,
      native,
      projectId,
      restart,
      send,
      setSubTabChrome,
      t,
      tab.chrome,
      tab.id,
      terminalId,
    ],
  )

  const onDecide = useCallback(
    (request: ChatPermissionRequest, decision: PermissionDecision, mode?: string) => {
      if (mode) setPermissionMode(tab.id, mode)
      respond(tab.id, request, decision)
    },
    [respond, setPermissionMode, tab.id],
  )

  const chatItems = chat?.items
  const chatToolResults = chat?.toolResults
  const gallery = useMemo(
    () => (chatItems && chatToolResults ? collectChatImages(chatItems, chatToolResults) : []),
    [chatItems, chatToolResults],
  )
  const [viewer, setViewer] = useState<{ images: ChatImage[]; index: number } | null>(null)
  const openImage = useCallback(
    (image: ChatImage) => {
      const index = gallery.indexOf(image)
      setViewer(index >= 0 ? { images: gallery, index } : { images: [image], index: 0 })
    },
    [gallery],
  )
  const closeViewer = useCallback(() => setViewer(null), [])
  const [insertRequest, setInsertRequest] = useState<{ token: number; text: string } | null>(null)
  const comment = useCallback(
    (text: string) => setInsertRequest((current) => ({ token: (current?.token ?? 0) + 1, text })),
    [],
  )
  const media = useMemo(() => ({ cwd, comment }), [cwd, comment])
  const pageViewer = useCallback(
    (index: number) => setViewer((current) => (current ? { ...current, index } : current)),
    [],
  )

  if (!chat) {
    return <div className={styles.root} />
  }

  const awaiting = chat.pending.map((request) => request.toolUseId ?? '').join(' ')
  const allVisible = chat.items.filter((item) => item.kind !== 'assistant' || !item.parentToolUseId)
  const hiddenCount = Math.max(0, allVisible.length - HISTORY_WINDOW * historyWindows)
  const visible = hiddenCount ? allVisible.slice(hiddenCount) : allVisible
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
    <OpenImageContext.Provider value={openImage}>
      <ChatMediaContext.Provider value={media}>
        <div className={styles.root}>
          {mcpPanelOpen ? (
            <McpServersPanel
              tabId={tab.id}
              onClose={() => setMcpPanelOpen(false)}
              onManage={mcpFeatureOn ? openMcpManager : undefined}
            />
          ) : null}
          {viewer ? (
            <ImageViewer
              images={viewer.images}
              index={viewer.index}
              onIndexChange={pageViewer}
              onClose={closeViewer}
            />
          ) : null}
          <div
            className={styles.scroll}
            ref={scrollRef}
            onScroll={onScroll}
            onWheel={onWheel}
            onPointerDown={onPointerDown}
          >
            <div className={styles.thread}>
              {chat.status === 'error' ? (
                <StartFailure chat={chat} onRetry={() => void restart(tab.id)} />
              ) : allVisible.length === 0 ? (
                <div className={styles.empty}>
                  {agent === 'hermes' ? (
                    <HermesHero
                      title={t('claudeChat.emptyTitleAgent', { agent: 'Hermes' })}
                      hint={
                        chat.status === 'starting'
                          ? t('claudeChat.starting')
                          : t('hermesAssistant.emptyHint')
                      }
                    />
                  ) : (
                    <>
                      <AgentIcon type={agent} size={40} theme={terminalTheme} />
                      <div className={styles.emptyTitle}>
                        {agentName
                          ? t('claudeChat.emptyTitleAgent', { agent: agentName })
                          : t('claudeChat.emptyTitle')}
                      </div>
                      <div className={styles.emptyHint}>
                        {chat.status === 'starting'
                          ? t('claudeChat.starting')
                          : t('claudeChat.emptyHint', { folder })}
                      </div>
                    </>
                  )}
                  {chat.account?.subscriptionType ? (
                    <div className={styles.emptyAccount}>
                      {chat.account.subscriptionType}
                      {chat.account.email ? ` · ${chat.account.email}` : ''}
                    </div>
                  ) : null}
                </div>
              ) : (
                <>
                  {hiddenCount ? (
                    <button
                      type="button"
                      className={styles.showEarlier}
                      onClick={() => {
                        revealScrollRef.current = scrollRef.current?.scrollHeight ?? null
                        setHistoryWindows((n) => n + 1)
                      }}
                    >
                      {t('claudeChat.showEarlier', {
                        count: String(Math.min(hiddenCount, HISTORY_WINDOW)),
                      })}
                    </button>
                  ) : null}
                  {visible.map((item) => {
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
                        return (
                          <Notice key={item.id} item={item} agentName={agentName ?? 'Claude'} />
                        )
                      case 'result':
                        return item.isError ? (
                          <div key={item.id} className={styles.notice} data-tone="error">
                            {item.text || t('claudeChat.turnFailed')}
                          </div>
                        ) : null
                      default:
                        return null
                    }
                  })}
                </>
              )}
              {showWorking ? <WorkingIndicator /> : null}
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
              {native ? (
                <AgentStrip
                  tasks={chat.tasks}
                  order={chat.taskOrder}
                  toolResults={chat.toolResults}
                  lead={{
                    name: 'Claude',
                    model: chat.activeModel,
                    contextTokens: chat.contextTokens,
                  }}
                />
              ) : null}
              {native ? <UsageBanner accountId={tab.chat?.accountId} busy={chat.busy} /> : null}
              {isLinkableCousin(agent) && cousinsFeature && linkedClaude ? (
                <CousinTasks claudeTabId={linkedClaude} agent={agent} />
              ) : null}
              <Composer
                busy={chat.busy}
                disabled={chat.status === 'error'}
                models={chat.models}
                model={chat.modelChoice}
                mode={chat.permissionMode}
                modes={modes}
                commands={composerCommands}
                effort={chat.effort}
                contextUsage={contextUsage(chat)}
                autoCompactAt={autoCompactShare(chat)}
                focusToken={0}
                cwd={cwd}
                insertRequest={insertRequest}
                paletteSections={paletteSections}
                onSend={onSend}
                onStop={() => interrupt(tab.id)}
                onModelChange={(model) => setModel(tab.id, model)}
                onModeChange={(mode) => setPermissionMode(tab.id, mode)}
                onEffortChange={(level) => setEffort(tab.id, level)}
                onCompact={native || agent === 'codex' ? () => compact(tab.id) : undefined}
                master={
                  native
                    ? {
                        on: masterOn,
                        onToggle: () => useClaudeChatStore.getState().setMaster(!masterOn),
                      }
                    : undefined
                }
                chrome={native ? { on: Boolean(tab.chrome), onToggle: toggleChrome } : undefined}
                cousins={
                  native && cousinsFeature
                    ? { on: tab.cousins ?? [], onChange: changeCousins }
                    : undefined
                }
                extraChips={
                  native && (masterOn || kanbanFeature) ? (
                    <>
                      {masterOn ? <AgentLauncher tabId={tab.id} up compact /> : null}
                      {kanbanFeature ? <KanbanButton tabId={tab.id} /> : null}
                    </>
                  ) : isLinkableCousin(agent) && cousinsFeature ? (
                    <>
                      <CousinLinkChip
                        codex={{ projectId, terminalId, tabId: tab.id }}
                        cousinOf={tab.cousinOf}
                        agent={agent}
                      />
                      {linkedClaude ? (
                        <SendToClaudeChip
                          codexTabId={tab.id}
                          claudeTabId={linkedClaude}
                          agent={agent}
                        />
                      ) : null}
                    </>
                  ) : undefined
                }
                agentName={agentName}
              />
              <div className={styles.conversationRow}>
                <ConversationBar
                  cwd={cwd}
                  sessionId={tab.sessionId ?? chat.sessionId ?? undefined}
                  canBrowse={native && Boolean(cwd)}
                  busy={chat.busy}
                  historyOpen={historyOpen}
                  openElsewhere={openElsewhere}
                  onHistoryOpenChange={setHistoryOpen}
                  onNew={newConversation}
                  onOpen={openConversation}
                  mcp={
                    mcpManaged
                      ? { problems: mcpProblems, onOpen: () => setMcpPanelOpen(true) }
                      : undefined
                  }
                />
                <div className={styles.composerHints} aria-hidden>
                  {t('claudeChat.composerHints')}
                </div>
              </div>
            </div>
          </div>
        </div>
      </ChatMediaContext.Provider>
    </OpenImageContext.Provider>
  )
})
