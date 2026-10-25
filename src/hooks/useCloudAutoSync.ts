import { useEffect } from 'react'

import { useCloudSyncStore } from '../stores/cloudSyncStore'
import { useProjectsStore } from '../stores/projectsStore'

const CHANGE_DELAY_MS = 60_000
const PERIOD_MS = 15 * 60_000
const STARTUP_DELAY_MS = 6_000

/**
 * Keeps a signed-in account in sync: once after the workspace loads, a minute after preferences
 * or projects change, and every fifteen minutes. Guests and signed-out users never reach the
 * server.
 */
export function useCloudAutoSync(hydrated: boolean): void {
  useEffect(() => {
    if (!hydrated) return
    const { refreshStatus, syncNow } = useCloudSyncStore.getState()
    let timer: number | undefined
    const schedule = () => {
      if (!useCloudSyncStore.getState().status?.connected) return
      window.clearTimeout(timer)
      timer = window.setTimeout(() => void syncNow(), CHANGE_DELAY_MS)
    }

    // The first sync waits until the app has drawn and spawned its terminals; it is not part of
    // showing the first screen.
    let startup: number | undefined
    void refreshStatus().then((status) => {
      if (status?.connected) startup = window.setTimeout(() => void syncNow(), STARTUP_DELAY_MS)
    })

    const unsubscribe = useProjectsStore.subscribe((state, previous) => {
      if (state.preferences !== previous.preferences || state.projects !== previous.projects) {
        schedule()
      }
    })
    const interval = window.setInterval(() => void syncNow(), PERIOD_MS)
    return () => {
      unsubscribe()
      window.clearTimeout(timer)
      window.clearTimeout(startup)
      window.clearInterval(interval)
    }
  }, [hydrated])
}
