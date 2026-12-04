import type { UnlistenFn } from '@tauri-apps/api/event'
import { create } from 'zustand'

import { type AcpDriver, createAcpDriver } from '../lib/claudeChat/acp'
import { antigravityUserMessage, createAntigravityTranslator } from '../lib/claudeChat/antigravity'
import { type CousinTaskOutcome, createCodexDriver } from '../lib/claudeChat/codex'
import { chromeLaunchArgs, withChromeAgent, withChromePrompt } from '../lib/claudeChat/chrome'
import { withKanbanPrompt } from '../lib/claudeChat/kanban'
import { translateGrokEvent } from '../lib/claudeChat/grok'
import { masterArgs } from '../lib/claudeChat/master'
import {
  type McpControl,
  parseClaudeMcpAuth,
  parseClaudeMcpStatus,
} from '../lib/claudeChat/mcpServers'
import {
  addLocalUserMessage,
  addNotice,
  appendLog,
  type ChatImage,
  type ChatItem,
  type ChatPermissionRequest,
  type ChatState,
  contextUsage,
  controlRequest,
  createChatState,
  historyToState,
  type PermissionDecision,
  permissionResponse,
  reduceChatEvent,
  stopRunningTasks,
  userMessage,
} from '../lib/claudeChat/protocol'
import { cousinsClaudeArgs } from '../lib/cousins'
import { screenAcpServers, screenClaudeArgs } from '../lib/screenCapture'
import { secondBrainAcpServers, secondBrainClaudeArgs, secondBrainTunnel } from '../lib/secondBrain'
import {
  claudeChatHistory,
  claudeChatRunning,
  claudeChatSend,
  claudeChatStart,
  claudeChatStop,
  hermesRemoteHome,
  listenClaudeChatEvents,
  listenClaudeChatExit,
  listenClaudeChatLog,
} from '../lib/tauri/claudeChat'
import { useProjectsStore } from './projectsStore'

/** CLIs the chat can drive. Claude speaks the native protocol; the rest are translated. */
export type ChatAgent = 'claude' | 'antigravity' | 'grok' | 'kimi' | 'hermes' | 'codex'

export const CHAT_AGENTS: readonly string[] = [
  'claude',
  'antigravity',
  'grok',
  'kimi',
  'hermes',
  'codex',
]

export const CHAT_AGENT_NAMES: Record<ChatAgent, string> = {
  claude: 'Claude',
  antigravity: 'Antigravity',
  grok: 'Grok',
  kimi: 'Kimi',
  hermes: 'Hermes',
  codex: 'Codex',
}

/** The personal Hermes chat, which belongs to no project and so is never pruned. */
export const ASSISTANT_CHAT_ID = 'athena-hermes-assistant'

/** Chats of the other Hermes agents (profiles): `athena-hermes:<profile>`. */
const HERMES_AGENT_CHAT_PREFIX = 'athena-hermes:'

/** The chat id of a Hermes agent; the main one keeps the original assistant id. */
export function hermesAgentChatId(profile: string | undefined): string {
  return !profile || profile === 'default' ? ASSISTANT_CHAT_ID : HERMES_AGENT_CHAT_PREFIX + profile
}

/** The Hermes agent a chat id belongs to (`default` for the main one), or null. */
export function hermesAgentOfChat(id: string): string | null {
  if (id === ASSISTANT_CHAT_ID) return 'default'
  return id.startsWith(HERMES_AGENT_CHAT_PREFIX) ? id.slice(HERMES_AGENT_CHAT_PREFIX.length) : null
}

/** How long a delegated task may run in a chat before the leading Claude chat gets a timeout. */
const COUSIN_TASK_TIMEOUT_MS = 15 * 60_000

/** The last text an assistant wrote among `items`. */
function lastAnswer(items: readonly ChatItem[]): string {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (item.kind !== 'assistant') continue
    for (let b = item.blocks.length - 1; b >= 0; b -= 1) {
      const block = item.blocks[b]
      if (block.type === 'text' && block.text.trim()) return block.text.trim()
    }
  }
  return ''
}

/** Agents the chat drives over the Agent Client Protocol. */
const ACP_AGENTS: readonly ChatAgent[] = ['kimi', 'hermes']
/** Agents whose JSON-RPC session the webview drives itself (ACP, and Codex's app-server). */
const DRIVEN_AGENTS: readonly ChatAgent[] = [...ACP_AGENTS, 'codex']

export type ChatEntry = ChatState & {
  /** Backend process generation; null while nothing is running for this tab. */
  generation: number | null
  agent: ChatAgent
}

export type ChatStartOptions = {
  cwd: string
  agent?: ChatAgent
  /** Hermes only: run it over SSH on this host, in `remoteCwd` there. */
  remoteHost?: string
  remoteCwd?: string
  /** Hermes only: which of its agents (profiles) answers; none is the main one. */
  hermesProfile?: string
  sessionId?: string
  model?: string
  permissionMode?: string
  effort?: string
  extraArgs?: string[]
  /** Claude only: cousin agents connected to this chat. */
  cousins?: string[]
  /** Claude only: start with the Claude in Chrome integration, so it can act in the real browser. */
  chrome?: boolean
  onSessionId?: (sessionId: string) => void
  onTurnComplete?: () => void
  onSettingsChange?: (settings: { model: string; permissionMode: string; effort?: string }) => void
}

type ClaudeChatStore = {
  chats: Record<string, ChatEntry>
  /** Starts the tab's chat unless one is already starting or running. */
  ensure: (tabId: string, options: ChatStartOptions) => Promise<void>
  restart: (tabId: string, options?: Partial<ChatStartOptions>) => Promise<void>
  /** Ends the process but keeps the conversation on screen. */
  stop: (tabId: string) => Promise<void>
  /** Ends the process and forgets the tab (it was closed). */
  dispose: (tabId: string) => Promise<void>
  send: (tabId: string, text: string, images?: ChatImage[]) => void
  respond: (tabId: string, request: ChatPermissionRequest, decision: PermissionDecision) => void
  interrupt: (tabId: string) => void
  setModel: (tabId: string, model: string) => void
  setPermissionMode: (tabId: string, mode: string) => void
  /** Connects cousin agents to a Claude chat; it restarts (after its turn) to pick them up. */
  setCousins: (tabId: string, cousins: string[]) => void
  /** Lets a Claude chat act in the person's Chrome, or stops it; it restarts to apply. */
  setChrome: (tabId: string, on: boolean) => void
  /** The browser Claude should prefer, by the name set in the extension; restarts chats using it. */
  setChromeBrowser: (name: string) => void
  setEffort: (tabId: string, effort: string) => void
  /**
   * Runs a task a linked Claude chat delegated inside this Codex chat, in a thread of its own; null
   * when this chat cannot take it now (not running, or busy with the person's own turn).
   */
  runCousinTask: (
    tabId: string,
    task: string,
    mode: 'read' | 'write',
  ) => Promise<CousinTaskOutcome> | null
  /** The chat's MCP servers and what can be done with them; null for agents without controls. */
  mcpControl: (tabId: string) => McpControl | null
  /** Summarises the conversation so far to free context (`/compact`). */
  compact: (tabId: string) => void
  /** Turns master mode on or off; Claude chats restart (after their turn) to pick it up. */
  setMaster: (on: boolean) => void
}

/** Whether new Claude chats lead a team of subagents. Unset means on. */
export function masterEnabled(): boolean {
  return useProjectsStore.getState().preferences.claudeChatMaster ?? true
}

/** The browser rule and the navigator agent, with the preferred browser from Preferences. */
function chromeTeamArgs(args: readonly string[], on: boolean): string[] {
  const preferred = useProjectsStore.getState().preferences.claudeChromeBrowser
  return withChromeAgent(withChromePrompt(args, on, preferred), on)
}

function tabHasOwnPrompt(existing: readonly string[] = []): boolean {
  return existing.some((arg) => arg === '--agents' || arg.startsWith('--append-system-prompt'))
}

/** Master mode flags, unless the tab already brings its own agents or system prompt. */
function masterLaunchArgs(existing: readonly string[] = []): string[] {
  if (tabHasOwnPrompt(existing)) return []
  const kanban = useProjectsStore.getState().preferences.enabledFeatures.kanban
  return withKanbanPrompt(masterEnabled() ? masterArgs() : [], kanban)
}

const listeners = new Map<string, UnlistenFn[]>()
const options = new Map<string, ChatStartOptions>()
const queues = new Map<string, unknown[]>()
const frames = new Map<string, number>()
/** Streaming deltas are applied in batches: 30 updates a second reads as live and halves the work. */
const FLUSH_MS = 33
/** Messages typed before the process finished starting. */
const outboxes = new Map<string, unknown[]>()
/** Per-process translators for agents that do not speak Claude's stream-json. */
const translators = new Map<string, (raw: unknown) => unknown[]>()
/** ACP and Codex sessions, one per running process. */
const drivers = new Map<
  string,
  AcpDriver & {
    liveSettings?: boolean
    compact?: () => void
    runTask?: (content: unknown[], mode: 'read' | 'write') => Promise<CousinTaskOutcome>
    abortTask?: (reason: string) => void
    close?: (reason: string) => void
    mcp?: McpControl
    /** No turn is open: nothing on the agent's side can end a turn the chat still shows. */
    isIdle?: () => boolean
  }
>()

/** After asking an agent to stop, how long the chat waits before ending the turn itself. */
const INTERRUPT_GRACE_MS = 5000

/** Control requests whose reply goes to a caller (the MCP panel), not into the chat. */
const controlCalls = new Map<
  string,
  {
    tabId: string
    resolve: (reply: unknown) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }
>()
const CONTROL_TIMEOUT_MS = 60_000

function settleControlCall(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) return false
  const { type, response } = raw as { type?: unknown; response?: unknown }
  if (type !== 'control_response' || typeof response !== 'object' || response === null) return false
  const reply = response as {
    request_id?: unknown
    subtype?: unknown
    error?: unknown
    response?: unknown
  }
  const waiting = controlCalls.get(String(reply.request_id))
  if (!waiting) return false
  controlCalls.delete(String(reply.request_id))
  clearTimeout(waiting.timer)
  if (reply.subtype === 'error') waiting.reject(new Error(String(reply.error ?? 'error')))
  else waiting.resolve(reply.response)
  return true
}

function rejectControlCalls(tabId: string, reason: string) {
  for (const [id, waiting] of controlCalls) {
    if (waiting.tabId !== tabId) continue
    controlCalls.delete(id)
    clearTimeout(waiting.timer)
    waiting.reject(new Error(reason))
  }
}
/** Forgets a tab's session; a delegated task still running there ends as failed. */
function dropDriver(tabId: string) {
  drivers.get(tabId)?.close?.('The Codex chat stopped before finishing the task.')
  drivers.delete(tabId)
}
/** Prompts typed before the ACP driver existed. */
const acpOutboxes = new Map<string, unknown[][]>()
/** Recent automatic reconnects per tab, so a server that keeps dropping is not retried forever. */
const reconnects = new Map<string, number[]>()
/** SSH reports a lost connection (not a command failure) with this exit code. */
const SSH_CONNECTION_LOST = 255
const RECONNECT_LIMIT = 3
const RECONNECT_WINDOW_MS = 120_000

/** Tabs whose settings change waits for the running turn before the process restarts. */
const pendingRestarts = new Set<string>()
/** Context share at which a finished turn triggers `/compact` by itself. */
export const AUTO_COMPACT_AT = 0.8
/**
 * And a ceiling in tokens: with a 1M window, 80% is never reached, and every call of a long
 * conversation resends hundreds of thousands of tokens (measured: a two-day chat averaged 253k
 * per call, 98M tokens read in total, without one compaction).
 */
export const AUTO_COMPACT_TOKENS = 200_000

/** The share of this chat's window where automatic compaction starts. */
export function autoCompactShare(state: { contextWindow: number }): number {
  if (!state.contextWindow) return AUTO_COMPACT_AT
  return Math.min(AUTO_COMPACT_AT, AUTO_COMPACT_TOKENS / state.contextWindow)
}
/**
 * Off after an automatic compaction, so it never loops. It comes back when usage drops under the
 * threshold, or when the conversation has grown well past where the compaction left it: a summary
 * can stay above the threshold, and waiting for a drop would leave the chat growing for good.
 */
const autoCompactArmed = new Map<string, boolean>()
/** The lowest usage seen since the last automatic compaction. */
const autoCompactFloor = new Map<string, number>()
/** Growth after a compaction that allows the next one. */
export const AUTO_COMPACT_REARM_TOKENS = 50_000

/** Whether automatic compaction may fire again after it went off, and the floor to keep. */
export function rearmAfterCompaction(
  usage: number,
  floor: number | undefined,
  contextWindow: number,
): { armed: boolean; floor: number } {
  const lowest = Math.min(floor ?? usage, usage)
  const growth = contextWindow ? AUTO_COMPACT_REARM_TOKENS / contextWindow : 0.05
  return { armed: usage >= lowest + growth, floor: lowest }
}

function blankEntry(overrides: Partial<ChatEntry> = {}): ChatEntry {
  return { ...createChatState(), generation: null, agent: 'claude', ...overrides }
}

/** Claude takes model, mode and effort changes live; other agents restart on the same session. */
function isNative(chat: ChatEntry): boolean {
  return chat.agent === 'claude'
}

export const useClaudeChatStore = create<ClaudeChatStore>((set, get) => {
  const entry = (tabId: string): ChatEntry => get().chats[tabId] ?? blankEntry()

  const patch = (tabId: string, fn: (current: ChatEntry) => ChatEntry) =>
    set((state) => ({ chats: { ...state.chats, [tabId]: fn(state.chats[tabId] ?? blankEntry()) } }))

  const flush = (tabId: string) => {
    frames.delete(tabId)
    const queue = queues.get(tabId)
    if (!queue?.length) return
    queues.set(tabId, [])
    const before = entry(tabId)
    let next: ChatEntry = before
    for (const event of queue)
      next = { ...reduceChatEvent(next, event), generation: next.generation, agent: next.agent }
    patch(tabId, () => next)
    if (before.busy && !next.busy && pendingRestarts.delete(tabId)) void get().restart(tabId)

    const hooks = options.get(tabId)
    if (next.sessionId && next.sessionId !== before.sessionId) hooks?.onSessionId?.(next.sessionId)
    if (before.busy && !next.busy) hooks?.onTurnComplete?.()

    const usage = contextUsage(next)
    const threshold = autoCompactShare(next)
    if (usage < threshold) {
      autoCompactArmed.set(tabId, true)
      autoCompactFloor.delete(tabId)
    } else if (autoCompactArmed.get(tabId) === false && !next.busy) {
      const rearm = rearmAfterCompaction(usage, autoCompactFloor.get(tabId), next.contextWindow)
      autoCompactFloor.set(tabId, rearm.floor)
      if (rearm.armed) {
        autoCompactArmed.set(tabId, true)
        autoCompactFloor.delete(tabId)
      }
    }
    const autoCompact =
      isNative(next) && (useProjectsStore.getState().preferences.claudeChatAutoCompact ?? true)
    if (
      autoCompact &&
      before.busy &&
      !next.busy &&
      usage >= threshold &&
      autoCompactArmed.get(tabId) !== false
    ) {
      autoCompactArmed.set(tabId, false)
      patch(
        tabId,
        (c) => addNotice(c, 'info', String(Math.round(usage * 100)), 'autoCompact') as ChatEntry,
      )
      get().compact(tabId)
    }
  }

  const enqueue = (tabId: string, event: unknown) => {
    const queue = queues.get(tabId) ?? []
    queue.push(event)
    queues.set(tabId, queue)
    if (!frames.has(tabId))
      frames.set(
        tabId,
        window.setTimeout(() => flush(tabId), FLUSH_MS),
      )
  }

  const write = (tabId: string, message: unknown) => {
    const current = entry(tabId)
    if (current.generation === null) {
      outboxes.set(tabId, [...(outboxes.get(tabId) ?? []), message])
      return
    }
    void claudeChatSend(tabId, message).catch((error: unknown) =>
      patch(tabId, (c) => addNotice(c, 'error', String(error)) as ChatEntry),
    )
  }

  const attach = async (tabId: string) => {
    if (listeners.has(tabId)) return
    listeners.set(tabId, [])
    const unlisteners = await Promise.all([
      listenClaudeChatEvents(tabId, (line) => {
        try {
          const raw: unknown = JSON.parse(line)
          if (settleControlCall(raw)) return
          const translate = drivers.get(tabId)?.receive ?? translators.get(tabId)
          if (translate) translate(raw).forEach((event) => enqueue(tabId, event))
          else enqueue(tabId, raw)
        } catch {
          patch(tabId, (c) => appendLog(c, line) as ChatEntry)
        }
      }),
      listenClaudeChatLog(tabId, (line) => patch(tabId, (c) => appendLog(c, line) as ChatEntry)),
      listenClaudeChatExit(tabId, (payload) => {
        flush(tabId)
        rejectControlCalls(tabId, 'The chat stopped.')
        drivers.get(tabId)?.close?.('The Codex chat stopped before finishing the task.')
        // A remote agent whose SSH connection dropped comes back on its own, on the same
        // conversation; the answer that was streaming is lost, so the person is told to resend.
        const current = entry(tabId)
        const remote = Boolean(options.get(tabId)?.remoteHost)
        if (
          remote &&
          payload.code === SSH_CONNECTION_LOST &&
          current.generation === payload.generation
        ) {
          const now = Date.now()
          const recent = (reconnects.get(tabId) ?? []).filter((t) => now - t < RECONNECT_WINDOW_MS)
          if (recent.length < RECONNECT_LIMIT) {
            reconnects.set(tabId, [...recent, now])
            patch(tabId, (c) => {
              const lost: ChatEntry = {
                ...c,
                generation: null,
                busy: false,
                pending: [],
                streamingId: null,
              }
              return addNotice(lost, 'error', '', 'reconnecting') as ChatEntry
            })
            window.setTimeout(() => void get().restart(tabId), 1500)
            return
          }
        }
        patch(tabId, (c) => {
          if (c.generation !== payload.generation) return c
          const ended: ChatEntry = {
            ...stopRunningTasks(c),
            generation: null,
            status: 'exited',
            busy: false,
            pending: [],
            streamingId: null,
          }
          return addNotice(
            ended,
            payload.code ? 'error' : 'info',
            String(payload.code ?? ''),
            'exited',
          ) as ChatEntry
        })
      }),
    ])
    if (listeners.has(tabId)) listeners.set(tabId, unlisteners)
    else unlisteners.forEach((off) => off())
  }

  /** Launch flags carry the settings of a translated agent; a running turn finishes first. */
  const restartForSettings = (tabId: string) => {
    const current = entry(tabId)
    if (current.generation === null) return
    if (current.busy) pendingRestarts.add(tabId)
    else void get().restart(tabId)
  }

  const notifySettings = (tabId: string) => {
    const current = entry(tabId)
    options.get(tabId)?.onSettingsChange?.({
      model: current.modelChoice,
      permissionMode: current.permissionMode,
      effort: current.effort ?? undefined,
    })
  }

  const start = async (tabId: string, opts: ChatStartOptions) => {
    options.set(tabId, opts)
    const previous = get().chats[tabId]
    const agent: ChatAgent = opts.agent ?? previous?.agent ?? 'claude'
    if (agent === 'antigravity') translators.set(tabId, createAntigravityTranslator())
    else if (agent === 'grok') translators.set(tabId, translateGrokEvent)
    else translators.delete(tabId)
    // Grok resumes by id, so a new conversation gets one before its first turn.
    if (agent === 'grok' && !opts.sessionId && !previous?.sessionId) {
      opts = { ...opts, sessionId: crypto.randomUUID() }
      options.set(tabId, opts)
      opts.onSessionId?.(opts.sessionId as string)
    }
    dropDriver(tabId)
    // A new process cannot reach the agents the previous one started.
    patch(tabId, (c) => ({
      ...stopRunningTasks(c),
      agent,
      status: 'starting',
      error: null,
      generation: null,
      modelChoice: opts.model || c.modelChoice,
      permissionMode: opts.permissionMode || c.permissionMode,
      effort: opts.effort || c.effort,
      sessionId: opts.sessionId ?? c.sessionId,
    }))
    await attach(tabId)

    // A fresh view of a resumed session shows what was said before; a restart keeps what is
    // already on screen.
    // Only Claude's transcripts can be read back; other agents start from what is on screen.
    if (agent === 'claude' && opts.sessionId && !previous?.items.length) {
      try {
        const history = await claudeChatHistory(opts.cwd, opts.sessionId)
        patch(tabId, (c) => ({
          ...historyToState(c, history),
          generation: c.generation,
          agent: c.agent,
        }))
      } catch (error) {
        patch(tabId, (c) => appendLog(c, String(error)) as ChatEntry)
      }
    }

    try {
      // A remote Hermes works in a folder on the server; ask it for its home when none is set.
      // An SSH failure (host key changed, no key) surfaces here, before anything starts.
      if (agent === 'hermes' && opts.remoteHost && !opts.remoteCwd) {
        opts = { ...opts, remoteCwd: await hermesRemoteHome(opts.remoteHost) }
        options.set(tabId, opts)
      }
      const current = entry(tabId)
      // A Hermes on a server reaches the Second Brain through this chat's own SSH connection.
      const tunnel = agent === 'hermes' && opts.remoteHost ? await secondBrainTunnel() : null
      const result = await claudeChatStart({
        id: tabId,
        cwd: opts.cwd,
        sessionId: current.sessionId ?? opts.sessionId,
        model: current.modelChoice,
        permissionMode: current.permissionMode,
        effort: current.effort ?? undefined,
        extraArgs:
          agent === 'claude'
            ? [
                ...(opts.extraArgs ?? []),
                ...chromeLaunchArgs(opts.chrome, opts.extraArgs),
                ...(await secondBrainClaudeArgs(opts.cwd, opts.extraArgs)),
                ...(await screenClaudeArgs(opts.extraArgs)),
                // The tab's own system prompt is left as it is; otherwise the browser rule joins
                // master mode's.
                ...(tabHasOwnPrompt(opts.extraArgs)
                  ? []
                  : chromeTeamArgs(
                      masterLaunchArgs(opts.extraArgs),
                      chromeLaunchArgs(opts.chrome, opts.extraArgs).length > 0,
                    )),
                ...(await cousinsClaudeArgs(opts.cousins, opts.extraArgs, tabId)),
              ]
            : [],
        agent,
        remoteHost: agent === 'hermes' ? opts.remoteHost : undefined,
        hermesProfile: agent === 'hermes' ? opts.hermesProfile : undefined,
        brainTunnelPort: tunnel?.port,
      })
      patch(tabId, (c) => ({ ...c, generation: result.generation }))
      if (agent === 'codex') {
        const servers = [...(await secondBrainAcpServers(opts.cwd)), ...(await screenAcpServers())]
        const driver = createCodexDriver({
          cwd: opts.cwd,
          sessionId: current.sessionId ?? opts.sessionId,
          settings: () => {
            const live = entry(tabId)
            return {
              model: live.modelChoice,
              effort: live.effort ?? undefined,
              permissionMode: live.permissionMode,
            }
          },
          // Athena's servers join the ones in the person's own Codex config, for this thread only.
          config: Object.fromEntries(
            servers.flatMap((server) =>
              'command' in server
                ? [[`mcp_servers.${server.name}`, { command: server.command, args: server.args }]]
                : [],
            ),
          ),
          write: (message) => {
            void claudeChatSend(tabId, message).catch((error: unknown) =>
              patch(tabId, (c) => addNotice(c, 'error', String(error)) as ChatEntry),
            )
          },
          onFatal: (error) => patch(tabId, (c) => ({ ...c, status: 'error', error, busy: false })),
        })
        drivers.set(tabId, driver)
        for (const content of acpOutboxes.get(tabId) ?? []) driver.prompt(content)
        acpOutboxes.delete(tabId)
      } else if (ACP_AGENTS.includes(agent)) {
        const driver = createAcpDriver({
          cwd: opts.remoteHost ? (opts.remoteCwd ?? opts.cwd) : opts.cwd,
          // Local agents start the server themselves; a remote Hermes gets the tunnelled endpoint.
          mcpServers: opts.remoteHost
            ? tunnel
              ? [tunnel.server]
              : []
            : [...(await secondBrainAcpServers(opts.cwd)), ...(await screenAcpServers())],
          sessionId: current.sessionId ?? opts.sessionId,
          model:
            current.modelChoice && current.modelChoice !== 'default'
              ? current.modelChoice
              : undefined,
          write: (message) => {
            void claudeChatSend(tabId, message).catch((error: unknown) =>
              patch(tabId, (c) => addNotice(c, 'error', String(error)) as ChatEntry),
            )
          },
          onFatal: (error) => patch(tabId, (c) => ({ ...c, status: 'error', error, busy: false })),
        })
        drivers.set(tabId, driver)
        for (const content of acpOutboxes.get(tabId) ?? []) driver.prompt(content)
        acpOutboxes.delete(tabId)
      }
      // An exit that landed before the generation was known was ignored above; catch it here.
      const live = await claudeChatRunning(tabId).catch(() => result.generation)
      if (live !== result.generation) {
        flush(tabId)
        patch(tabId, (c) => {
          if (c.generation !== result.generation) return c
          const ended: ChatEntry = {
            ...stopRunningTasks(c),
            generation: null,
            status: 'exited',
            busy: false,
            pending: [],
          }
          return addNotice(ended, 'error', c.log.slice(-6).join('\n')) as ChatEntry
        })
        return
      }
      const pending = outboxes.get(tabId) ?? []
      outboxes.delete(tabId)
      pending.forEach((message) => write(tabId, message))
    } catch (error) {
      outboxes.delete(tabId)
      patch(tabId, (c) => ({ ...c, status: 'error', error: String(error), busy: false }))
    }
  }

  /**
   * A delegated task run as a normal turn of a chat without a task driver (Antigravity): the task
   * goes in as a message and the outcome is the last answer once the turn ends. Read-only tasks
   * ask the agent not to change files, since its approvals are fixed when the chat starts.
   */
  const runTaskInChat = (
    tabId: string,
    task: string,
    mode: 'read' | 'write',
  ): Promise<CousinTaskOutcome> | null => {
    const current = entry(tabId)
    if (current.generation === null || current.busy || current.status !== 'ready') return null
    patch(tabId, (c) => addNotice(c, 'info', mode, 'cousinTask') as ChatEntry)
    const start = entry(tabId).items.length
    const text =
      mode === 'read'
        ? `${task}\n\n(Read-only task from the Claude chat leading you: do not change files.)`
        : task
    get().send(tabId, text)
    return new Promise<CousinTaskOutcome>((resolve) => {
      let settled = false
      const finish = (outcome: CousinTaskOutcome) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        unsubscribe()
        resolve(outcome)
      }
      const check = (state: ClaudeChatStore) => {
        const chat = state.chats[tabId]
        if (!chat || chat.generation === null) {
          finish({ ok: false, text: 'The chat closed before the task ended.' })
          return
        }
        const fresh = chat.items.slice(start)
        const result = fresh.find((item) => item.kind === 'result')
        if (!result || result.kind !== 'result') return
        finish({ ok: !result.isError, text: lastAnswer(fresh) || result.text })
      }
      const unsubscribe = useClaudeChatStore.subscribe(check)
      const timer = setTimeout(
        () => finish({ ok: false, text: 'The task did not finish in time.' }),
        COUSIN_TASK_TIMEOUT_MS,
      )
      check(get())
    })
  }

  return {
    chats: {},

    ensure: async (tabId, opts) => {
      options.set(tabId, opts)
      const current = get().chats[tabId]
      if (current && (current.status === 'starting' || current.status === 'ready')) return
      if (current && (current.status === 'exited' || current.status === 'error')) return
      await start(tabId, opts)
    },

    restart: async (tabId, overrides = {}) => {
      const base = options.get(tabId)
      if (!base) return
      patch(tabId, (c) => ({ ...c, generation: null }))
      await claudeChatStop(tabId).catch(() => undefined)
      await start(tabId, {
        ...base,
        ...overrides,
        sessionId: entry(tabId).sessionId ?? base.sessionId,
      })
    },

    stop: async (tabId) => {
      patch(tabId, (c) => ({ ...c, generation: null, status: 'idle', busy: false, pending: [] }))
      await claudeChatStop(tabId).catch(() => undefined)
    },

    dispose: async (tabId) => {
      listeners.get(tabId)?.forEach((off) => off())
      listeners.delete(tabId)
      options.delete(tabId)
      queues.delete(tabId)
      outboxes.delete(tabId)
      translators.delete(tabId)
      dropDriver(tabId)
      rejectControlCalls(tabId, 'The chat closed.')
      acpOutboxes.delete(tabId)
      reconnects.delete(tabId)
      pendingRestarts.delete(tabId)
      autoCompactArmed.delete(tabId)
      const frame = frames.get(tabId)
      if (frame !== undefined) window.clearTimeout(frame)
      frames.delete(tabId)
      set((state) => {
        const chats = { ...state.chats }
        delete chats[tabId]
        return { chats }
      })
      await claudeChatStop(tabId).catch(() => undefined)
    },

    send: (tabId, text, images = []) => {
      if (!text.trim() && images.length === 0) return
      patch(tabId, (c) => addLocalUserMessage(c, text, images) as ChatEntry)
      const message = userMessage(text, images)
      const agent = entry(tabId).agent
      if (DRIVEN_AGENTS.includes(agent)) {
        const content = ((message.message as { content?: unknown[] }).content ?? []) as unknown[]
        const driver = drivers.get(tabId)
        if (driver) driver.prompt(content)
        else acpOutboxes.set(tabId, [...(acpOutboxes.get(tabId) ?? []), content])
        return
      }
      write(tabId, agent === 'antigravity' ? antigravityUserMessage(message) : message)
    },

    respond: (tabId, request, decision) => {
      patch(tabId, (c) => ({
        ...c,
        pending: c.pending.filter((p) => p.requestId !== request.requestId),
      }))
      const driver = drivers.get(tabId)
      if (driver?.ownsPermission(request.requestId)) {
        driver.answerPermission(request.requestId, decision)
        return
      }
      write(tabId, permissionResponse(request, decision))
    },

    interrupt: (tabId) => {
      const driver = drivers.get(tabId)
      if (driver) {
        // ACP and Codex cancel in place; the turn then ends with its own result.
        driver.cancel()
        patch(tabId, (c) => addNotice(c, 'info', '', 'interrupted') as ChatEntry)
        // A turn the agent no longer has (or that never answers) is ended here, so the chat
        // never stays "working" with nothing to stop.
        const settle = () => {
          if (drivers.get(tabId) !== driver || !entry(tabId).busy) return
          driver.abortTask?.('Interrupted by the person in Athena.')
          patch(tabId, (c) => ({
            ...stopRunningTasks(c),
            busy: false,
            pending: [],
            streamingId: null,
          }))
        }
        if (driver.isIdle?.()) settle()
        else window.setTimeout(settle, INTERRUPT_GRACE_MS)
        return
      }
      if (isNative(entry(tabId))) {
        write(tabId, controlRequest({ subtype: 'interrupt' }))
        return
      }
      // Neither agy nor one-turn Grok take an interrupt: end the process, resume the conversation.
      patch(
        tabId,
        (c) =>
          addNotice({ ...c, busy: false, pending: [] }, 'info', '', 'interrupted') as ChatEntry,
      )
      void get().restart(tabId)
    },

    setModel: (tabId, model) => {
      patch(tabId, (c) => ({ ...c, modelChoice: model }))
      const driver = drivers.get(tabId)
      if (driver) driver.setModel(model)
      else if (!isNative(entry(tabId))) restartForSettings(tabId)
      else if (entry(tabId).generation !== null)
        write(tabId, controlRequest({ subtype: 'set_model', model }))
      notifySettings(tabId)
    },

    setEffort: (tabId, effort) => {
      patch(tabId, (c) => ({ ...c, effort }))
      if (drivers.get(tabId)?.liveSettings) {
        // Applied with the next turn.
      } else if (!isNative(entry(tabId))) restartForSettings(tabId)
      else if (entry(tabId).generation !== null) {
        write(
          tabId,
          controlRequest({ subtype: 'apply_flag_settings', settings: { effortLevel: effort } }),
        )
      }
      notifySettings(tabId)
    },

    mcpControl: (tabId) => {
      const sync = (control: McpControl): McpControl => ({
        ...control,
        // The palette's list and the composer's count follow what the panel reads.
        list: async () => {
          const servers = await control.list()
          patch(tabId, (c) => ({
            ...c,
            mcpServers: servers.map((server) => ({ name: server.name, status: server.status })),
          }))
          return servers
        },
      })
      const driven = drivers.get(tabId)?.mcp
      if (driven) return sync(driven)
      if (entry(tabId).agent !== 'claude') return null
      const call = (request: Record<string, unknown>) =>
        new Promise<unknown>((resolve, reject) => {
          if (entry(tabId).generation === null) {
            reject(new Error('The chat is not running.'))
            return
          }
          const message = controlRequest(request) as { request_id: string }
          const timer = setTimeout(() => {
            controlCalls.delete(message.request_id)
            reject(new Error('The agent did not answer.'))
          }, CONTROL_TIMEOUT_MS)
          controlCalls.set(message.request_id, { tabId, resolve, reject, timer })
          write(tabId, message)
        })
      return sync({
        list: async () => parseClaudeMcpStatus(await call({ subtype: 'mcp_status' })),
        reconnect: async (serverName) => {
          await call({ subtype: 'mcp_reconnect', serverName })
        },
        authenticate: async (serverName) =>
          parseClaudeMcpAuth(await call({ subtype: 'mcp_authenticate', serverName })),
        setEnabled: async (serverName, enabled) => {
          await call({ subtype: 'mcp_toggle', serverName, enabled })
        },
        signOut: async (serverName) => {
          await call({ subtype: 'mcp_clear_auth', serverName })
        },
      })
    },

    runCousinTask: (tabId, task, mode) => {
      const driver = drivers.get(tabId)
      const current = entry(tabId)
      if (!driver && current.agent === 'antigravity') {
        return runTaskInChat(tabId, task, mode)
      }
      if (!driver?.runTask || current.generation === null || current.busy) return null
      if (driver.isIdle?.() === false) return null
      if (current.status !== 'ready') return null
      patch(
        tabId,
        (c) => addLocalUserMessage(addNotice(c, 'info', mode, 'cousinTask'), task, []) as ChatEntry,
      )
      return driver.runTask([{ type: 'text', text: task }], mode)
    },

    compact: (tabId) => {
      if (entry(tabId).busy) return
      const driver = drivers.get(tabId)
      if (driver?.compact) {
        driver.compact()
        return
      }
      if (!isNative(entry(tabId))) return
      get().send(tabId, '/compact')
    },

    setCousins: (tabId, cousins) => {
      const current = options.get(tabId)
      if (current) options.set(tabId, { ...current, cousins })
      if (entry(tabId).agent === 'claude') restartForSettings(tabId)
    },

    setChrome: (tabId, on) => {
      const current = options.get(tabId)
      if (current) options.set(tabId, { ...current, chrome: on })
      if (entry(tabId).agent === 'claude') restartForSettings(tabId)
    },

    setChromeBrowser: (name) => {
      const next = name.trim() || undefined
      if (next === useProjectsStore.getState().preferences.claudeChromeBrowser) return
      useProjectsStore.getState().setPreferences({ claudeChromeBrowser: next })
      for (const [tabId, chat] of Object.entries(get().chats)) {
        if (chat.agent === 'claude' && options.get(tabId)?.chrome) restartForSettings(tabId)
      }
    },

    setMaster: (on) => {
      useProjectsStore.getState().setPreferences({ claudeChatMaster: on })
      for (const [tabId, chat] of Object.entries(get().chats)) {
        if (chat.agent === 'claude') restartForSettings(tabId)
      }
    },

    setPermissionMode: (tabId, mode) => {
      patch(tabId, (c) => ({ ...c, permissionMode: mode }))
      if (drivers.get(tabId)?.liveSettings) {
        // Applied with the next turn.
      } else if (!isNative(entry(tabId))) restartForSettings(tabId)
      else if (entry(tabId).generation !== null) {
        write(tabId, controlRequest({ subtype: 'set_permission_mode', mode }))
      }
      notifySettings(tabId)
    },
  }
})

let pruningInstalled = false

/**
 * Ends the chat process of a tab that was closed, deleted or disabled. Chats outlive their view on
 * purpose (switching tabs keeps them working), so the tab list is what decides when they stop.
 */
export function installClaudeChatPruning(): void {
  if (pruningInstalled) return
  pruningInstalled = true
  useProjectsStore.subscribe((state) => {
    const running = Object.keys(useClaudeChatStore.getState().chats)
    if (!running.length) return
    const live = new Set<string>()
    for (const project of state.projects) {
      for (const terminal of project.terminals) {
        if (terminal.disabled) continue
        for (const tab of terminal.tabs) live.add(tab.id)
      }
    }
    for (const tabId of running) {
      // Hermes agent chats live outside projects; they end only when their view restarts them.
      if (!live.has(tabId) && hermesAgentOfChat(tabId) === null) {
        void useClaudeChatStore.getState().dispose(tabId)
      }
    }
  })
}
