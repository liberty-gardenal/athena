import { useEffect } from 'react'
import { create } from 'zustand'

import type { ChatImage } from '../lib/claudeChat/protocol'
import { chatOptionsForTab } from '../lib/claudeChat/tabOptions'
import {
  chatMeta,
  chatSnapshot,
  chatSummaries,
  locateTab,
  phoneDecision,
  projectChats,
} from '../lib/remoteRelay'
import {
  cloudRelaySend,
  cloudRelayStart,
  cloudRelayStop,
  listenCloudRelay,
  listenCloudRelayStatus,
} from '../lib/tauri/cloudRelay'
import { getProjectDefaultCwd } from '../lib/terminalFactory'
import { AGENT_TYPE_LABELS, type BuiltinAgentType } from '../lib/types'
import { CHAT_AGENTS, hermesAgentOfChat, useClaudeChatStore } from '../stores/claudeChatStore'
import { useCloudSyncStore } from '../stores/cloudSyncStore'
import { useProjectsStore } from '../stores/projectsStore'

type CloudRelayState = {
  connected: boolean
  error: string | null
  /** Phones connected through the relay right now. */
  phones: number
}

export const useCloudRelayStore = create<CloudRelayState>(() => ({
  connected: false,
  error: null,
  phones: 0,
}))

/** Changes are batched so a streaming answer does not flood the phone. */
const PUBLISH_MS = 350
const ICON_SIZE = 96
/** Agents a chat can be started with from the phone. */
const PHONE_NEW_CHAT_AGENTS = new Set(['claude', 'codex'])
/** Images a phone may attach to one message, and the size each may take. */
const PHONE_IMAGES = 3
const PHONE_IMAGE_BYTES = 200_000

/** The photos a phone attached: images only, a few, small. */
function phoneImages(raw: unknown): ChatImage[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, PHONE_IMAGES).flatMap((image: unknown, index): ChatImage[] => {
    if (typeof image !== 'object' || image === null) return []
    const { mediaType, data, label } = image as Record<string, unknown>
    if (typeof mediaType !== 'string' || !/^image\/(png|jpeg|webp|gif)$/.test(mediaType)) return []
    if (typeof data !== 'string' || !data || data.length > PHONE_IMAGE_BYTES) return []
    if (!/^[A-Za-z0-9+/=]+$/.test(data)) return []
    return [
      {
        mediaType,
        data,
        label: typeof label === 'string' && label.length <= 40 ? label : `Image ${index + 1}`,
      },
    ]
  })
}

/** Where a chat tab lives, with its pane, so it can start without being on screen. */
function findChatTab(tabId: string) {
  for (const project of useProjectsStore.getState().projects) {
    for (const terminal of project.terminals) {
      const tab = terminal.tabs.find((item) => item.id === tabId)
      if (tab) return { project, terminal, tab }
    }
  }
  return null
}

/** Project pictures are stored full size; the phone gets a small square JPEG of each. */
async function thumbnail(source: string): Promise<string | null> {
  try {
    const image = new Image()
    image.src = source
    await image.decode()
    const side = Math.min(image.naturalWidth, image.naturalHeight)
    if (!side) return null
    const canvas = document.createElement('canvas')
    canvas.width = ICON_SIZE
    canvas.height = ICON_SIZE
    canvas
      .getContext('2d')
      ?.drawImage(
        image,
        (image.naturalWidth - side) / 2,
        (image.naturalHeight - side) / 2,
        side,
        side,
        0,
        0,
        ICON_SIZE,
        ICON_SIZE,
      )
    return canvas.toDataURL('image/jpeg', 0.82)
  } catch {
    // A picture the webview cannot read (or a remote one without CORS) stays off the phone.
    return null
  }
}

/**
 * Publishes Athena's chats to paired phones through the cloud relay while the "remote through the
 * cloud" preference is on, and carries out what the phone asks: send, answer a prompt, stop.
 */
export function useCloudRelay(hydrated: boolean): void {
  const enabled = useProjectsStore((s) => s.preferences.cloudRemote === true)
  const signedIn = useCloudSyncStore((s) => s.status?.connected === true)

  useEffect(() => {
    if (!hydrated || !enabled || !signedIn) {
      void cloudRelayStop().catch(() => undefined)
      useCloudRelayStore.setState({ connected: false, phones: 0 })
      return
    }

    const open = new Set<string>()
    let phonesConnected = 0
    let lastList = ''
    let lastProjects = ''
    /** project id -> { source picture, thumbnail sent } */
    const icons = new Map<string, { source: string; thumb: string | null }>()
    let iconsSent = ''
    const lastSnapshots = new Map<string, string>()
    let timer: number | undefined
    const offs: (() => void)[] = []
    let disposed = false

    const send = (message: unknown) => void cloudRelaySend(message).catch(() => undefined)

    const publish = (force = false) => {
      // Snapshots cost CPU on every streaming batch; with no phone there is nobody to send them to.
      if (!phonesConnected && !force) return
      const chats = useClaudeChatStore.getState().chats
      const projects = useProjectsStore.getState().projects
      const agents = useProjectsStore.getState().preferences.hermesAgents ?? {}
      const list = chatSummaries(chats, projects, (id) => {
        const agent = hermesAgentOfChat(id)
        if (agent === null) return null
        return agent === 'default' ? 'Hermes' : `Hermes · ${agents[agent]?.label || agent}`
      })
      const listText = JSON.stringify(list)
      if (force || listText !== lastList) {
        lastList = listText
        send({ type: 'chats', chats: list })
      }
      const projectList = JSON.stringify(projectChats(projects, chats))
      if (force || projectList !== lastProjects) {
        lastProjects = projectList
        send({
          type: 'projects',
          projects: JSON.parse(projectList),
          agents: [...PHONE_NEW_CHAT_AGENTS],
        })
      }
      void publishIcons(list, projects, force)
      for (const id of open) {
        const chat = chats[id]
        if (!chat) continue
        const place = locateTab(projects, id)
        const summary = list.find((c) => c.id === id)
        const body = {
          type: 'chat',
          id,
          title: summary?.title ?? 'Chat',
          agent: chat.agent,
          project: summary?.project ?? '',
          busy: chat.busy,
          meta: chatMeta(chat),
          ...chatSnapshot(chat, place?.cwd ?? ''),
        }
        const text = JSON.stringify(body)
        if (force || lastSnapshots.get(id) !== text) {
          lastSnapshots.set(id, text)
          send(body)
        }
      }
    }

    const publishIcons = async (
      list: { projectId: string | null }[],
      projects: { id: string; iconUrl?: string }[],
      force: boolean,
    ) => {
      for (const id of new Set(list.map((chat) => chat.projectId).filter(Boolean) as string[])) {
        const source = projects.find((p) => p.id === id)?.iconUrl ?? ''
        if (!source || icons.get(id)?.source === source) continue
        icons.set(id, { source, thumb: await thumbnail(source) })
      }
      if (disposed) return
      const payload = Object.fromEntries(
        [...icons].filter(([, icon]) => icon.thumb).map(([id, icon]) => [id, icon.thumb]),
      )
      const text = JSON.stringify(payload)
      if (force || text !== iconsSent) {
        iconsSent = text
        if (Object.keys(payload).length) send({ type: 'icons', icons: payload })
      }
    }

    /** Starts a chat tab's process without showing it on the desktop. */
    const startTab = async (tabId: string) => {
      const found = findChatTab(tabId)
      if (!found || !CHAT_AGENTS.includes(found.tab.type)) return
      await useClaudeChatStore
        .getState()
        .ensure(tabId, chatOptionsForTab(found.project.id, found.terminal, found.tab))
    }

    const schedule = () => {
      if (timer !== undefined) return
      timer = window.setTimeout(() => {
        timer = undefined
        publish()
      }, PUBLISH_MS)
    }

    const handle = async (message: Record<string, unknown>) => {
      const chatId = typeof message.chat === 'string' ? message.chat : ''
      const store = useClaudeChatStore.getState()
      switch (message.type) {
        case 'presence':
          phonesConnected = Number(message.mobiles) || 0
          useCloudRelayStore.setState({ phones: phonesConnected })
          if (phonesConnected > 0) publish(true)
          return
        case 'list':
          return publish(true)
        case 'open':
          if (chatId) {
            open.add(chatId)
            lastSnapshots.delete(chatId)
            publish()
          }
          return
        case 'close':
          open.delete(chatId)
          return
        case 'send': {
          const text = typeof message.text === 'string' ? message.text.slice(0, 20_000) : ''
          const images = phoneImages(message.images)
          if (!text.trim() && !images.length) return
          if (!store.chats[chatId]) await startTab(chatId)
          const chat = useClaudeChatStore.getState().chats[chatId]
          if (!chat) return
          // A chat that ended comes back on its conversation before the message goes in.
          if (chat.generation === null) await useClaudeChatStore.getState().restart(chatId)
          useClaudeChatStore.getState().send(chatId, text, images)
          return
        }
        case 'start':
          // Opening a chat that is not running yet starts it on the desktop, off screen.
          if (chatId && !store.chats[chatId]) await startTab(chatId)
          open.add(chatId)
          lastSnapshots.delete(chatId)
          publish(true)
          return
        case 'new': {
          const project = useProjectsStore
            .getState()
            .projects.find((item) => item.id === message.project)
          const agent = String(message.agent)
          if (!project || !PHONE_NEW_CHAT_AGENTS.has(agent)) return
          const cwd = getProjectDefaultCwd(project, useProjectsStore.getState().projects)
          const terminal = await useProjectsStore.getState().createAgentTerminal(project.id, {
            name: AGENT_TYPE_LABELS[agent as BuiltinAgentType] ?? agent,
            cwd,
            firstTab: { type: agent, cwd },
          })
          const tabId = terminal.tabs[0]?.id
          if (!tabId) return
          await startTab(tabId)
          open.add(tabId)
          publish(true)
          send({ type: 'created', ref: message.ref, chat: tabId })
          return
        }
        case 'set': {
          if (!store.chats[chatId]) return
          if (typeof message.model === 'string' && message.model)
            store.setModel(chatId, message.model)
          if (typeof message.mode === 'string' && message.mode)
            store.setPermissionMode(chatId, message.mode)
          return
        }
        case 'newConversation': {
          const found = findChatTab(chatId)
          if (!found || !store.chats[chatId] || store.chats[chatId].busy) return
          // The old conversation stays on disk; the tab starts a fresh one, on screen or not.
          useProjectsStore
            .getState()
            .setSubTabSessionId(found.project.id, found.terminal.id, chatId, undefined)
          await store.dispose(chatId)
          await useClaudeChatStore.getState().ensure(chatId, {
            ...chatOptionsForTab(found.project.id, found.terminal, found.tab),
            sessionId: undefined,
          })
          lastSnapshots.delete(chatId)
          publish(true)
          return
        }
        case 'compact':
          if (store.chats[chatId] && !store.chats[chatId].busy) store.compact(chatId)
          return
        case 'permission': {
          const chat = store.chats[chatId]
          const request = chat?.pending.find((p) => p.requestId === message.requestId)
          if (request)
            store.respond(chatId, request, phoneDecision(request, String(message.decision)))
          return
        }
        case 'interrupt':
          if (store.chats[chatId]?.busy) store.interrupt(chatId)
          return
        default:
          return
      }
    }

    void (async () => {
      const unlisten = await Promise.all([
        listenCloudRelay((message) => void handle(message)),
        listenCloudRelayStatus((status) => {
          useCloudRelayStore.setState({ connected: status.connected, error: status.error })
          if (status.connected) publish(true)
        }),
      ])
      if (disposed) unlisten.forEach((off) => off())
      else offs.push(...unlisten)
      await cloudRelayStart().catch((error: unknown) =>
        useCloudRelayStore.setState({ connected: false, error: String(error) }),
      )
    })()
    offs.push(useClaudeChatStore.subscribe(schedule), useProjectsStore.subscribe(schedule))

    return () => {
      disposed = true
      if (timer !== undefined) window.clearTimeout(timer)
      offs.forEach((off) => off())
      void cloudRelayStop().catch(() => undefined)
    }
  }, [hydrated, enabled, signedIn])
}
