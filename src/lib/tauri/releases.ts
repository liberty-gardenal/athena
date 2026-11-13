import { Channel, invoke } from '@tauri-apps/api/core'
import type { DownloadEvent } from '@tauri-apps/plugin-updater'

export async function downloadRelease(
  version: string,
  onEvent: (event: DownloadEvent) => void,
): Promise<void> {
  const channel = new Channel<DownloadEvent>()
  channel.onmessage = onEvent
  await invoke('download_release', { version, onEvent: channel })
}

export type AppUpdateInfo = {
  version: string
  currentVersion: string
  notes: string | null
  date: string | null
}

/**
 * Asks the Athena sync server for an update with this computer's Athena session (added on the
 * Rust side). Rejects with `update_sign_in`, `update_not_allowed` or `update_unavailable`.
 */
export async function appUpdateCheck(): Promise<AppUpdateInfo | null> {
  return invoke<AppUpdateInfo | null>('app_update_check')
}

/** Downloads the update the last check found; `installDownloadedRelease` installs it. */
export async function appUpdateDownload(onEvent: (event: DownloadEvent) => void): Promise<void> {
  const channel = new Channel<DownloadEvent>()
  channel.onmessage = onEvent
  await invoke('app_update_download', { onEvent: channel })
}

export async function installDownloadedRelease(): Promise<void> {
  await invoke('install_downloaded_release')
}
