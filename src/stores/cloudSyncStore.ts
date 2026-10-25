import { create } from 'zustand'

import type { CloudProjectEntry, CloudSessionEntry } from '../lib/cloudDocuments'
import { runCloudSync } from '../lib/cloudSync'
import { type CloudSyncStatus, cloudSyncStatus } from '../lib/tauri'
import { useProjectsStore } from './projectsStore'

type CloudSyncState = {
  status: CloudSyncStatus | null
  syncing: boolean
  lastSyncAt: number | null
  error: string | null
  projectsElsewhere: CloudProjectEntry[]
  sessionsElsewhere: CloudSessionEntry[]
  refreshStatus: () => Promise<CloudSyncStatus | null>
  setStatus: (status: CloudSyncStatus | null) => void
  /** Runs one full sync when signed in; a second call while one runs is ignored. */
  syncNow: () => Promise<void>
  clearRemote: () => void
}

export const useCloudSyncStore = create<CloudSyncState>((set, get) => ({
  status: null,
  syncing: false,
  lastSyncAt: null,
  error: null,
  projectsElsewhere: [],
  sessionsElsewhere: [],

  refreshStatus: async () => {
    const status = await cloudSyncStatus().catch(() => null)
    set({ status })
    return status
  },

  setStatus: (status) => set({ status }),

  clearRemote: () => set({ projectsElsewhere: [], sessionsElsewhere: [], lastSyncAt: null }),

  syncNow: async () => {
    if (get().syncing) return
    const status = get().status ?? (await get().refreshStatus())
    if (!status?.connected) return
    set({ syncing: true, error: null })
    try {
      const { preferences, projects, setPreferences } = useProjectsStore.getState()
      const result = await runCloudSync(preferences, projects, setPreferences)
      set({
        projectsElsewhere: result.projectsElsewhere,
        sessionsElsewhere: result.sessionsElsewhere,
        lastSyncAt: Date.now(),
      })
    } catch (error) {
      set({ error: String(error) })
    } finally {
      set({ syncing: false })
      await get().refreshStatus()
    }
  },
}))
