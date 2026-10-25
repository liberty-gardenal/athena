/**
 * Whether the person is looking at Athena: the document is visible and the window has focus.
 * Pollers and animations read this to idle while the app sits behind another window, and the
 * `data-window-inactive` attribute on `<html>` lets CSS pause its animations too.
 */

type Listener = (active: boolean) => void

const listeners = new Set<Listener>()
let focused = true
let installed = false

function visible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden'
}

export function isWindowActive(): boolean {
  return focused && visible()
}

function publish(): void {
  const active = isWindowActive()
  if (typeof document !== 'undefined') {
    if (active) delete document.documentElement.dataset.windowInactive
    else document.documentElement.dataset.windowInactive = ''
  }
  for (const listener of listeners) listener(active)
}

/** Calls `listener` whenever the window becomes active or inactive; returns the unsubscribe. */
export function onWindowActivity(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Wires the window and document events once; safe to call again. */
export function installWindowActivity(): void {
  if (installed || typeof window === 'undefined') return
  installed = true
  window.addEventListener('focus', () => {
    focused = true
    publish()
  })
  window.addEventListener('blur', () => {
    focused = false
    publish()
  })
  document.addEventListener('visibilitychange', publish)
  publish()
}

/** Test seam: resets the module so each test starts from a focused, visible window. */
export function resetWindowActivityForTests(): void {
  listeners.clear()
  focused = true
  installed = false
  if (typeof document !== 'undefined') delete document.documentElement.dataset.windowInactive
}
