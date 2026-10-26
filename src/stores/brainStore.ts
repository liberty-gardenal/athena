import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { create } from 'zustand'

import { secondBrainVault } from '../lib/secondBrain'
import {
  BRAIN_CHANGED_EVENT,
  brainBinary,
  brainGraph,
  type BrainGraphData,
  type BrainNoteInfo,
  brainNoteInfo,
  brainOpen,
  brainReindex,
  brainSearch,
  type BrainSearchHit,
  type BrainStats,
  brainStats,
  brainWriteNote,
  readTextFile,
} from '../lib/tauri'

export type BrainGraphMode = 'local' | 'vault'

/** Hops around the selected note in the local graph. */
const LOCAL_DEPTH = 2

type BrainState = {
  status: 'idle' | 'opening' | 'ready' | 'noVault' | 'error'
  error: string | null
  vault: string | null
  binaryPath: string | null
  stats: BrainStats | null
  reindexing: boolean

  graphMode: BrainGraphMode
  graph: BrainGraphData | null
  graphLoading: boolean

  query: string
  results: BrainSearchHit[]
  searching: boolean

  selected: string | null
  note: BrainNoteInfo | null
  preview: string | null

  open: () => Promise<void>
  refreshStats: () => Promise<void>
  reindex: () => Promise<void>
  setGraphMode: (mode: BrainGraphMode) => Promise<void>
  loadGraph: () => Promise<void>
  search: (query: string) => Promise<void>
  select: (path: string | null) => Promise<void>
  /** Writes an edited note back to the vault and reloads it. */
  saveNote: (path: string, content: string) => Promise<void>
}

let unlistenChanged: UnlistenFn | null = null
let searchSeq = 0

export const useBrainStore = create<BrainState>((set, get) => ({
  status: 'idle',
  error: null,
  vault: null,
  binaryPath: null,
  stats: null,
  reindexing: false,
  graphMode: 'vault',
  graph: null,
  graphLoading: false,
  query: '',
  results: [],
  searching: false,
  selected: null,
  note: null,
  preview: null,

  open: async () => {
    const vault = await secondBrainVault()
    if (!vault) {
      set({ status: 'noVault', vault: null, error: null })
      return
    }
    if (get().status === 'ready' && get().vault === vault) return
    set({ status: 'opening', error: null, vault })
    try {
      const [stats, binary] = await Promise.all([brainOpen(vault), brainBinary()])
      set({ status: 'ready', stats, binaryPath: binary.path })
      unlistenChanged ??= await listen(BRAIN_CHANGED_EVENT, () => {
        void get().refreshStats()
        void get().loadGraph()
      })
      await get().loadGraph()
    } catch (cause) {
      set({ status: 'error', error: String(cause) })
    }
  },

  refreshStats: async () => {
    if (get().status !== 'ready') return
    const stats = await brainStats().catch(() => null)
    if (stats) set({ stats })
  },

  reindex: async () => {
    if (get().status !== 'ready') return
    set({ reindexing: true })
    try {
      await brainReindex(false)
      await get().refreshStats()
      await get().loadGraph()
    } catch (cause) {
      set({ error: String(cause) })
    } finally {
      set({ reindexing: false })
    }
  },

  setGraphMode: async (graphMode) => {
    set({ graphMode })
    await get().loadGraph()
  },

  loadGraph: async () => {
    const { status, graphMode, selected } = get()
    if (status !== 'ready') return
    set({ graphLoading: true })
    try {
      const graph =
        graphMode === 'local' && selected
          ? await brainGraph({ center: selected, depth: LOCAL_DEPTH })
          : await brainGraph({})
      set({ graph })
    } catch (cause) {
      set({ error: String(cause) })
    } finally {
      set({ graphLoading: false })
    }
  },

  search: async (query) => {
    const seq = ++searchSeq
    set({ query })
    if (!query.trim()) {
      set({ results: [], searching: false })
      return
    }
    set({ searching: true })
    try {
      const found = await brainSearch({ query, limit: 20 })
      // A slower earlier search must not overwrite a newer one.
      if (seq === searchSeq) set({ results: found.results })
    } catch (cause) {
      if (seq === searchSeq) set({ results: [], error: String(cause) })
    } finally {
      if (seq === searchSeq) set({ searching: false })
    }
  },

  select: async (path) => {
    set({ selected: path, note: null, preview: null })
    if (!path) return
    const vault = get().stats?.vault
    try {
      // Read straight from the file: what the person reads here is not agent traffic, so it
      // stays out of the savings the brain_* tools report.
      const [note, content] = await Promise.all([
        brainNoteInfo(path),
        vault ? readTextFile(`${vault}/${path}`) : Promise.resolve(''),
      ])
      if (get().selected !== path) return
      set({ note, preview: content })
    } catch (cause) {
      if (get().selected === path) set({ error: String(cause) })
    }
    if (get().graphMode === 'local') await get().loadGraph()
  },

  saveNote: async (path, content) => {
    await brainWriteNote(path, content)
    if (get().selected === path) set({ preview: content })
    const note = await brainNoteInfo(path).catch(() => null)
    if (note && get().selected === path) set({ note })
    await get().refreshStats()
    await get().loadGraph()
  },
}))
