import { invoke } from '@tauri-apps/api/core'

/** Lets the athena-media scheme serve a folder (and everything below it) or one file. */
export async function mediaAllow(path: string): Promise<void> {
  await invoke('media_allow', { path })
}
