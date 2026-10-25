import { create } from 'zustand'

import {
  EMPTY_CLIP_REVIEW,
  type StudioClip,
  type StudioClipReview,
  studioClips,
  type StudioReview,
} from '../lib/studio'
import {
  studioListRuns,
  studioReadRun,
  type StudioRun,
  type StudioRunDetail,
  studioWriteReview,
} from '../lib/tauri/studio'
import { getProjectDefaultCwd } from '../lib/terminalFactory'
import { useClaudeChatStore } from './claudeChatStore'
import { selectActiveProject, useProjectsStore } from './projectsStore'
import { useUiStore } from './uiStore'

/** A pause after the last click before the review is written, so a burst is one write. */
const SAVE_DELAY_MS = 400

type StudioState = {
  runs: StudioRun[]
  loadingRuns: boolean
  error: string | null
  detail: StudioRunDetail | null
  clips: StudioClip[]
  loadingRun: boolean
  selectedClip: string | null
  review: StudioReview

  refresh: () => Promise<void>
  open: (dir: string) => Promise<void>
  selectClip: (id: string | null) => void
  updateClip: (id: string, patch: Partial<StudioClipReview>) => void
  /** Sends the review to the chat that runs the skill; resolves with that chat's tab id. */
  sendToChat: (message: string) => Promise<string>
}

let saveTimer: ReturnType<typeof setTimeout> | null = null

function parseReview(raw: unknown): StudioReview {
  const clips: Record<string, StudioClipReview> = {}
  const source = (raw as { clips?: unknown } | null)?.clips
  if (source && typeof source === 'object') {
    for (const [id, value] of Object.entries(source as Record<string, Partial<StudioClipReview>>)) {
      clips[id] = {
        decision:
          value.decision === 'approve' || value.decision === 'reject' ? value.decision : null,
        note: typeof value.note === 'string' ? value.note : '',
        trimIn: Number.isFinite(value.trimIn) ? Number(value.trimIn) : 0,
        trimOut: Number.isFinite(value.trimOut) ? Number(value.trimOut) : 0,
      }
    }
  }
  const sentAt = (raw as { sentAt?: unknown } | null)?.sentAt
  return { clips, ...(typeof sentAt === 'string' ? { sentAt } : {}) }
}

/** The project folder a run belongs to: `<project>/runs/<run>` → `<project>`. */
export function runProjectDir(runDir: string): string {
  const parts = runDir.replace(/\\/g, '/').replace(/\/$/, '').split('/')
  return parts.length > 2 && parts[parts.length - 2] === 'runs'
    ? parts.slice(0, -2).join('/')
    : parts.slice(0, -1).join('/')
}

const inside = (dir: string, folder: string) =>
  Boolean(folder) && (dir === folder || dir.startsWith(`${folder.replace(/\/$/, '')}/`))

/** The Claude chat already working in the run's project folder, if one is open. */
export function chatForRun(runDir: string): string | null {
  const chats = useClaudeChatStore.getState().chats
  let best: { id: string; depth: number } | null = null
  for (const project of useProjectsStore.getState().projects) {
    for (const terminal of project.terminals) {
      for (const tab of terminal.tabs) {
        if (tab.type !== 'claude' || !chats[tab.id] || !inside(runDir, tab.cwd)) continue
        if (!best || tab.cwd.length > best.depth) best = { id: tab.id, depth: tab.cwd.length }
      }
    }
  }
  return best?.id ?? null
}

function locateTab(tabId: string): { projectId: string; terminalId: string } | null {
  for (const project of useProjectsStore.getState().projects) {
    for (const terminal of project.terminals) {
      if (terminal.tabs.some((tab) => tab.id === tabId)) {
        return { projectId: project.id, terminalId: terminal.id }
      }
    }
  }
  return null
}

function showTerminal(projectId: string, terminalId: string): void {
  useProjectsStore.getState().openTerminalWorkspace(projectId, terminalId)
  const ui = useUiStore.getState()
  ui.setActiveTerminal(projectId, terminalId)
  ui.setActiveView('workspace')
  ui.requestPaneFocus(terminalId)
}

export const useStudioStore = create<StudioState>((set, get) => {
  const save = () => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      const { detail, review } = get()
      if (detail) {
        void studioWriteReview(detail.run.dir, review).catch((error: unknown) =>
          set({ error: String(error) }),
        )
      }
    }, SAVE_DELAY_MS)
  }

  return {
    runs: [],
    loadingRuns: false,
    error: null,
    detail: null,
    clips: [],
    loadingRun: false,
    selectedClip: null,
    review: { clips: {} },

    refresh: async () => {
      const folders = useProjectsStore.getState().preferences.studioFolders ?? []
      if (folders.length === 0) {
        set({ runs: [], loadingRuns: false })
        return
      }
      set({ loadingRuns: true, error: null })
      try {
        set({ runs: await studioListRuns(folders) })
      } catch (error) {
        set({ error: String(error) })
      } finally {
        set({ loadingRuns: false })
      }
    },

    open: async (dir) => {
      set({ loadingRun: true, error: null })
      try {
        const detail = await studioReadRun(dir)
        const clips = studioClips(detail)
        set({
          detail,
          clips,
          review: parseReview(detail.review),
          selectedClip:
            clips.find((clip) => clip.finalVideo || clip.preview)?.id ?? clips[0]?.id ?? null,
        })
      } catch (error) {
        set({ error: String(error) })
      } finally {
        set({ loadingRun: false })
      }
    },

    selectClip: (id) => set({ selectedClip: id }),

    updateClip: (id, patch) => {
      set((state) => ({
        review: {
          ...state.review,
          clips: {
            ...state.review.clips,
            [id]: { ...EMPTY_CLIP_REVIEW, ...state.review.clips[id], ...patch },
          },
        },
      }))
      save()
    },

    sendToChat: async (message) => {
      const { detail } = get()
      if (!detail) throw new Error('no_run')
      let tabId = chatForRun(detail.run.dir)
      let text = message
      if (!tabId) {
        const projectsState = useProjectsStore.getState()
        const folder = runProjectDir(detail.run.dir)
        const project =
          projectsState.projects.find((p) =>
            p.terminals.some((terminal) => terminal.tabs.some((tab) => inside(folder, tab.cwd))),
          ) ??
          selectActiveProject(projectsState) ??
          projectsState.projects[0]
        if (!project) throw new Error('no_project')
        const cwd = folder || getProjectDefaultCwd(project, projectsState.projects)
        const terminal = await projectsState.createAgentTerminal(project.id, {
          name: 'Studio',
          cwd,
          firstTab: { type: 'claude', cwd },
        })
        tabId = terminal.tabs[0]?.id ?? null
        if (!tabId) throw new Error('no_chat')
        // A new chat does not know the run: the skill picks it up from the folder.
        text = `/corte-viral\n${message}`
      }
      useClaudeChatStore.getState().send(tabId, text)
      set((state) => ({ review: { ...state.review, sentAt: new Date().toISOString() } }))
      save()
      const place = locateTab(tabId)
      if (place) showTerminal(place.projectId, place.terminalId)
      return tabId
    },
  }
})
