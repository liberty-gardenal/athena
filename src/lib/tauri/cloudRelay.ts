import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

/** Connects Athena to the remote relay on the sync server (outbound only). */
export function cloudRelayStart(): Promise<void> {
  return invoke('cloud_relay_start')
}

export function cloudRelayStop(): Promise<void> {
  return invoke('cloud_relay_stop')
}

export function cloudRelaySend(message: unknown): Promise<void> {
  return invoke('cloud_relay_send', { message: JSON.stringify(message) })
}

export type CloudRelayPairing = { url: string; expiresAt: number; qrSvg: string }

/** A single-use pairing link (two minutes) and its QR code. */
export function cloudRelayPairing(): Promise<CloudRelayPairing> {
  return invoke('cloud_relay_pairing')
}

export function listenCloudRelay(
  handler: (message: Record<string, unknown>) => void,
): Promise<UnlistenFn> {
  return listen<string>('cloud-relay://message', (event) => {
    try {
      const value: unknown = JSON.parse(event.payload)
      if (value && typeof value === 'object' && !Array.isArray(value))
        handler(value as Record<string, unknown>)
    } catch {
      // Not ours.
    }
  })
}

export function listenCloudRelayStatus(
  handler: (status: { connected: boolean; error: string | null }) => void,
): Promise<UnlistenFn> {
  return listen<{ connected: boolean; error: string | null }>('cloud-relay://status', (event) =>
    handler(event.payload),
  )
}
