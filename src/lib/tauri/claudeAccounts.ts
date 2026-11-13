import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

import type { ClaudeUsage } from './usage'

export const DEFAULT_CLAUDE_ACCOUNT = 'default'

export type ClaudeAccount = {
  id: string
  label: string
  /** Null for the default account, which uses ~/.claude. */
  configDir: string | null
  active: boolean
  loggedIn: boolean
  email: string | null
  subscription: string | null
}

export function claudeAccountsList(): Promise<ClaudeAccount[]> {
  return invoke('claude_accounts_list')
}

export function claudeAccountAdd(label: string): Promise<ClaudeAccount> {
  return invoke('claude_account_add', { label })
}

/** Resolves when the sign-in finishes; true when it succeeded. */
export function claudeAccountLogin(id: string): Promise<boolean> {
  return invoke('claude_account_login', { id })
}

export function claudeAccountLoginCancel(id: string): Promise<void> {
  return invoke('claude_account_login_cancel', { id })
}

/** Starts a sign-in by code; resolves with the link to open on any browser. */
export function claudeAccountCodeLoginStart(id: string): Promise<string> {
  return invoke('claude_account_code_login_start', { id })
}

/** Finishes it with the code that page showed; resolves with the account's email when known. */
export function claudeAccountCodeLoginFinish(id: string, code: string): Promise<string | null> {
  return invoke('claude_account_code_login_finish', { id, code })
}

export function claudeAccountCodeLoginCancel(id: string): Promise<void> {
  return invoke('claude_account_code_login_cancel', { id })
}

export function claudeAccountSetActive(id: string): Promise<void> {
  return invoke('claude_account_set_active', { id })
}

export function claudeAccountRename(id: string, label: string): Promise<void> {
  return invoke('claude_account_rename', { id, label })
}

export function claudeAccountRemove(id: string): Promise<void> {
  return invoke('claude_account_remove', { id })
}

export function claudeAccountUsage(id: string): Promise<ClaudeUsage> {
  return invoke('claude_account_usage', { id })
}

export function listenClaudeAccountLogin(
  id: string,
  handler: (line: string) => void,
): Promise<UnlistenFn> {
  return listen<string>(`claude-account://login/${id}`, (event) => handler(event.payload))
}
