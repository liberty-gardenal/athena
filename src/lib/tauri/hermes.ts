import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

/** The SSH target for a server address (its ~/.ssh/config alias when one points there). */
export function hermesResolveServer(address: string): Promise<string> {
  return invoke('hermes_resolve_server', { address })
}

/** Subscription providers Hermes can sign in to, as the CLI names them. */
export type HermesOAuthProvider =
  | 'anthropic'
  | 'openai-codex'
  | 'xai-oauth'
  | 'nous'
  | 'openrouter'
  | 'qwen-oauth'
  | 'minimax-oauth'

export type HermesKeyProvider =
  | 'openrouter'
  | 'anthropic'
  | 'openai'
  | 'groq'
  | 'gemini'
  | 'xai'
  | 'mistral'
  | 'deepinfra'
  | 'kimi'

/** Resolves when the sign-in ends; true when it succeeded. */
export function hermesMotorLogin(
  host: string | undefined,
  provider: HermesOAuthProvider,
): Promise<boolean> {
  return invoke('hermes_motor_login', { host, provider })
}

export function hermesMotorInput(text: string): Promise<void> {
  return invoke('hermes_motor_input', { text })
}

export function hermesMotorCancel(): Promise<void> {
  return invoke('hermes_motor_cancel')
}

export function hermesMotorSetKey(
  host: string | undefined,
  provider: HermesKeyProvider,
  key: string,
): Promise<void> {
  return invoke('hermes_motor_set_key', { host, provider, key })
}

/** `credentials`: the `hermes auth list` text; `keys`: comma-separated variable names that are set. */
export function hermesMotorStatus(
  host: string | undefined,
): Promise<{ credentials: string; keys: string }> {
  return invoke('hermes_motor_status', { host })
}

export function listenHermesMotor(handler: (line: string) => void): Promise<UnlistenFn> {
  return listen<string>('hermes-motor://output', (event) => handler(event.payload))
}

/**
 * Starts Hermes' web dashboard where Hermes runs (through an SSH tunnel when remote) and returns
 * the local URL that shows it.
 */
export function hermesDashboardOpen(host: string | undefined): Promise<string> {
  return invoke('hermes_dashboard_open', { host })
}
