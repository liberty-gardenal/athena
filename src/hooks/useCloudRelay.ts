import { useEffect } from 'react'
import { create } from 'zustand'

import { chatSnapshot, chatSummaries, locateTab, phoneDecision } from '../lib/remoteRelay'
import {
  cloudRelaySend,
  cloudRelayStart,
  cloudRelayStop,
  listenCloudRelay,
  listenCloudRelayStatus,
} from '../lib/tauri/cloudRelay'
import { ASSISTANT_CHAT_ID, useClaudeChatStore } from '../stores/claudeChatStore'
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
      const list = chatSummaries(chats, projects, ASSISTANT_CHAT_ID)
      const listText = JSON.stringify(list)
      if (force || listText !== lastList) {
        lastList = listText
        send({ type: 'chats', chats: list })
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
          const chat = store.chats[chatId]
          if (!chat || !text.trim()) return
          // A chat that ended comes back on its conversation before the message goes in.
          if (chat.generation === null) await store.restart(chatId)
          useClaudeChatStore.getState().send(chatId, text)
          return
        }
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
