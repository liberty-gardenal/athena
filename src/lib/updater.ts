import { relaunch } from '@tauri-apps/plugin-process'
import type { DownloadEvent } from '@tauri-apps/plugin-updater'

import { flushProjectsState } from '../stores/projectsStore'
import type { MessageKey } from './i18n'
import {
  appUpdateCheck,
  appUpdateDownload,
  downloadRelease,
  installDownloadedRelease,
} from './tauri/releases'

export type UpdateInfo = {
  version: string
  currentVersion: string
  /** Release notes (corpo do `latest.json`), se houver. */
  notes: string | null

  date: string | null
}

export type UpdateProgress = { downloaded: number; total: number }

const UPDATE_ERRORS: Record<string, MessageKey> = {
  update_sign_in: 'prefs.updateSignIn',
  update_not_allowed: 'prefs.updateNotAllowed',
  update_unavailable: 'prefs.updateUnavailable',
}

/** The message for a check the server refused, or null for any other failure. */
export function updateErrorKey(error: unknown): MessageKey | null {
  const text = error instanceof Error ? error.message : String(error)
  return UPDATE_ERRORS[text.trim()] ?? null
}

/** A check found an update that has not been downloaded yet. */
let pending = false

/**
 * Updates come from the Athena sync server, for signed-in accounts it lets have them (the
 * repository is private). Rejects with `update_sign_in`, `update_not_allowed` or
 * `update_unavailable` when that is why there is no answer.
 */
export async function checkForUpdate(): Promise<UpdateInfo | null> {
  const update = await appUpdateCheck()
  pending = update !== null
  return update
}

export async function installPendingUpdate(
  onProgress?: (progress: UpdateProgress) => void,
): Promise<void> {
  // The banner lives in the store and outlives this module: a hot reload in development, or any
  // path that re-evaluates this file, leaves the notice on screen with nothing behind it. Asking
  // again costs one request and keeps the button honest instead of failing on a lost reference.
  if (!pending) pending = (await appUpdateCheck()) !== null
  if (!pending) throw new Error('No update is pending: it may already be installed.')
  await appUpdateDownload(progressReporter(onProgress))
  pending = false
  // Installing exits the process on Windows, so nothing after it can save.
  await flushProjectsState().catch(() => {})
  await installDownloadedRelease()

  await relaunch()
}

export async function installRelease(
  version: string,
  onProgress?: (progress: UpdateProgress) => void,
): Promise<void> {
  await downloadRelease(version, progressReporter(onProgress))
  await flushProjectsState().catch(() => {})
  await installDownloadedRelease()
  await relaunch()
}

function progressReporter(
  onProgress?: (progress: UpdateProgress) => void,
): (event: DownloadEvent) => void {
  let total = 0
  let downloaded = 0
  return (event) => {
    switch (event.event) {
      case 'Started':
        total = event.data.contentLength ?? 0
        onProgress?.({ downloaded: 0, total })
        break
      case 'Progress':
        downloaded += event.data.chunkLength
        onProgress?.({ downloaded, total })
        break
      case 'Finished':
        onProgress?.({ downloaded: total, total })
        break
    }
  }
}
