import { invoke } from '@tauri-apps/api/core'

/** Lets the athena-media scheme serve a folder (and everything below it) or one file. */
export async function mediaAllow(path: string): Promise<void> {
  await invoke('media_allow', { path })
}

/** Lets the scheme serve one media file a chat shows (it must exist and have a media extension). */
export async function mediaAllowFile(path: string): Promise<void> {
  await invoke('media_allow_file', { path })
}

/** Shows an allowed media file selected in Finder / Explorer. */
export async function mediaReveal(path: string): Promise<void> {
  await invoke('media_reveal', { path })
}
