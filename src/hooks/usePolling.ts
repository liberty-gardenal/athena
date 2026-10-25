import { useEffect, useRef } from 'react'

import { isWindowActive, onWindowActivity } from '../lib/windowActivity'

/**
 * Runs `callback` now and every `intervalMs` while `enabled`, but only while the person is looking
 * at Athena: the timer stops when the window loses focus or is hidden, and the callback runs once
 * more the moment the window comes back, so nothing is stale when it is seen again.
 */
export function usePolling(callback: () => void, intervalMs: number, enabled = true): void {
  const savedCallback = useRef(callback)
  savedCallback.current = callback

  useEffect(() => {
    if (!enabled) return
    let id: number | null = null
    const tick = () => savedCallback.current()
    const start = () => {
      if (id !== null) return
      tick()
      id = window.setInterval(tick, intervalMs)
    }
    const stop = () => {
      if (id === null) return
      window.clearInterval(id)
      id = null
    }
    if (isWindowActive()) start()
    const off = onWindowActivity((active) => (active ? start() : stop()))
    return () => {
      off()
      stop()
    }
  }, [intervalMs, enabled])
}
