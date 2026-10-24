import type { UnlistenFn } from '@tauri-apps/api/event'
import { create } from 'zustand'

import {
  addLocalUserMessage,
  addNotice,
  appendLog,
  type ChatImage,
  type ChatPermissionRequest,
  type ChatState,
  controlRequest,
  createChatState,
  historyToState,
  type PermissionDecision,
  permissionResponse,
  reduceChatEvent,
  userMessage,
} from '../lib/claudeChat/protocol'
import {
  claudeChatHistory,
  claudeChatRunning,
  claudeChatSend,
  claudeChatStart,
  claudeChatStop,
  listenClaudeChatEvents,
  listenClaudeChatExit,
  listenClaudeChatLog,
} from '../lib/tauri/claudeChat'
import { useProjectsStore } from './projectsStore'

export type ChatEntry = ChatState & {
  /** Backend process generation; null while nothing is running for this tab. */
  generation: number | null
}

export type ChatStartOptions = {
  cwd: string
  sessionId?: string
  model?: string
  permissionMode?: string
  extraArgs?: string[]
  onSessionId?: (sessionId: string) => void
  onTurnComplete?: () => void
  onSettingsChange?: (settings: { model: string; permissionMode: string }) => void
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
}

const listeners = new Map<string, UnlistenFn[]>()
const options = new Map<string, ChatStartOptions>()
const queues = new Map<string, unknown[]>()
const frames = new Map<string, number>()
/** Messages typed before the process finished starting. */
const outboxes = new Map<string, unknown[]>()

function blankEntry(overrides: Partial<ChatEntry> = {}): ChatEntry {
  return { ...createChatState(), generation: null, ...overrides }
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
      next = { ...reduceChatEvent(next, event), generation: next.generation }
    patch(tabId, () => next)

    const hooks = options.get(tabId)
    if (next.sessionId && next.sessionId !== before.sessionId) hooks?.onSessionId?.(next.sessionId)
    if (before.busy && !next.busy) hooks?.onTurnComplete?.()
  }

  const enqueue = (tabId: string, event: unknown) => {
    const queue = queues.get(tabId) ?? []
    queue.push(event)
    queues.set(tabId, queue)
    if (!frames.has(tabId))
      frames.set(
        tabId,
        window.requestAnimationFrame(() => flush(tabId)),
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
          enqueue(tabId, JSON.parse(line))
        } catch {
          patch(tabId, (c) => appendLog(c, line) as ChatEntry)
        }
      }),
      listenClaudeChatLog(tabId, (line) => patch(tabId, (c) => appendLog(c, line) as ChatEntry)),
      listenClaudeChatExit(tabId, (payload) => {
        flush(tabId)
        patch(tabId, (c) => {
          if (c.generation !== payload.generation) return c
          const ended: ChatEntry = {
            ...c,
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

  const notifySettings = (tabId: string) => {
    const current = entry(tabId)
    options.get(tabId)?.onSettingsChange?.({
      model: current.modelChoice,
      permissionMode: current.permissionMode,
    })
  }

  const start = async (tabId: string, opts: ChatStartOptions) => {
    options.set(tabId, opts)
    const previous = get().chats[tabId]
    patch(tabId, (c) => ({
      ...c,
      status: 'starting',
      error: null,
      generation: null,
      modelChoice: opts.model || c.modelChoice,
      permissionMode: opts.permissionMode || c.permissionMode,
      sessionId: opts.sessionId ?? c.sessionId,
    }))
    await attach(tabId)

    // A fresh view of a resumed session shows what was said before; a restart keeps what is
    // already on screen.
    if (opts.sessionId && !previous?.items.length) {
      try {
        const history = await claudeChatHistory(opts.cwd, opts.sessionId)
        patch(tabId, (c) => ({ ...historyToState(c, history), generation: c.generation }))
      } catch (error) {
        patch(tabId, (c) => appendLog(c, String(error)) as ChatEntry)
      }
    }

    try {
      const current = entry(tabId)
      const result = await claudeChatStart({
        id: tabId,
        cwd: opts.cwd,
        sessionId: current.sessionId ?? opts.sessionId,
        model: current.modelChoice,
        permissionMode: current.permissionMode,
        extraArgs: opts.extraArgs,
      })
      patch(tabId, (c) => ({ ...c, generation: result.generation }))
      // An exit that landed before the generation was known was ignored above; catch it here.
      const live = await claudeChatRunning(tabId).catch(() => result.generation)
      if (live !== result.generation) {
        flush(tabId)
        patch(tabId, (c) => {
          if (c.generation !== result.generation) return c
          const ended: ChatEntry = {
            ...c,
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
      const frame = frames.get(tabId)
      if (frame !== undefined) window.cancelAnimationFrame(frame)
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
      write(tabId, userMessage(text, images))
    },

    respond: (tabId, request, decision) => {
      patch(tabId, (c) => ({
        ...c,
        pending: c.pending.filter((p) => p.requestId !== request.requestId),
      }))
      write(tabId, permissionResponse(request, decision))
    },

    interrupt: (tabId) => {
      write(tabId, controlRequest({ subtype: 'interrupt' }))
    },

    setModel: (tabId, model) => {
      patch(tabId, (c) => ({ ...c, modelChoice: model }))
      if (entry(tabId).generation !== null)
        write(tabId, controlRequest({ subtype: 'set_model', model }))
      notifySettings(tabId)
    },

    setPermissionMode: (tabId, mode) => {
      patch(tabId, (c) => ({ ...c, permissionMode: mode }))
      if (entry(tabId).generation !== null) {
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
      if (!live.has(tabId)) void useClaudeChatStore.getState().dispose(tabId)
    }
  })
}
