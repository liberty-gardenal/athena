import { useEffect, useState } from 'react'

import { mediaAllow } from './tauri'

/**
 * Local files in `<video>`, `<audio>` and `<img>` go through the `athena-media` scheme
 * (src-tauri/src/media_scheme.rs), which only serves what the app allowed first.
 */

const isWindows = typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent)
const allowed = new Map<string, Promise<void>>()

/** The URL the webview loads a local file from. */
export function mediaUrl(path: string): string {
  const encoded = path
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
    .replace(/^\//, '')
  // Windows reaches custom schemes through http://<scheme>.localhost.
  return isWindows
    ? `http://athena-media.localhost/${encoded}`
    : `athena-media://localhost/${encoded}`
}

/** Lets the scheme serve a folder (and everything below it) or one file. Asked once per path. */
export function allowMedia(path: string): Promise<void> {
  let pending = allowed.get(path)
  if (!pending) {
    pending = mediaAllow(path).catch((error: unknown) => {
      allowed.delete(path)
      throw error
    })
    allowed.set(path, pending)
  }
  return pending
}

export function resetMediaForTests(): void {
  allowed.clear()
}

/**
 * The URL for a local file once the scheme may serve it; null while that is being asked or
 * when the file is gone. `root` allows a whole folder instead (the Studio's run folder).
 */
export function useMediaSrc(path: string | null | undefined, root?: string): string | null {
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    setSrc(null)
    if (!path) return
    allowMedia(root ?? path)
      .then(() => {
        if (live) setSrc(mediaUrl(path))
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [path, root])
  return src
}
