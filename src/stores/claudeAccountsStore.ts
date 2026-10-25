import { create } from 'zustand'

import { loadClaudeUsage } from '../lib/claudeUsageCache'
import {
  type ClaudeAccount,
  claudeAccountAdd,
  claudeAccountLogin,
  claudeAccountRemove,
  claudeAccountSetActive,
  claudeAccountsList,
  claudeAccountUsage,
  type ClaudeUsage,
  DEFAULT_CLAUDE_ACCOUNT,
} from '../lib/tauri'
import { getLocale, translate } from '../lib/i18n'
import { useClaudeChatStore } from './claudeChatStore'
import { useUiStore } from './uiStore'

type ClaudeAccountsState = {
  accounts: ClaudeAccount[]
  loaded: boolean
  loading: boolean
  usage: Record<string, ClaudeUsage | null>
  /** Account whose browser sign-in is running. */
  signingIn: string | null
  refresh: () => Promise<void>
  refreshUsage: () => Promise<void>
  setActive: (id: string) => Promise<void>
  add: (label: string) => Promise<ClaudeAccount>
  signIn: (id: string) => Promise<boolean>
  remove: (id: string) => Promise<void>
}

let loading: Promise<void> | null = null

export const useClaudeAccountsStore = create<ClaudeAccountsState>((set, get) => ({
  accounts: [],
  loaded: false,
  loading: false,
  usage: {},
  signingIn: null,

  refresh: async () => {
    set({ loading: true })
    try {
      const accounts = await claudeAccountsList()
      set({ accounts: Array.isArray(accounts) ? accounts : [], loaded: true })
    } finally {
      set({ loading: false })
    }
    void get().refreshUsage()
  },

  refreshUsage: async () => {
    const entries = await Promise.all(
      get()
        .accounts.filter((account) => account.loggedIn)
        .map(
          async (account) =>
            [account.id, await claudeAccountUsage(account.id).catch(() => null)] as const,
        ),
    )
    set({ usage: Object.fromEntries(entries) })
  },

  setActive: async (id) => {
    await claudeAccountSetActive(id)
    set({ accounts: get().accounts.map((account) => ({ ...account, active: account.id === id })) })
    const picked = get().accounts.find((account) => account.id === id)
    const locale = getLocale()
    useUiStore.getState().pushToast({
      title: translate(locale, 'claudeAccounts.switched', {
        name:
          picked?.label ||
          picked?.email ||
          translate(
            locale,
            id === DEFAULT_CLAUDE_ACCOUNT ? 'claudeAccounts.main' : 'claudeAccounts.unnamed',
          ),
      }),
      body: picked?.subscription ?? '',
    })
    void loadClaudeUsage(true)
    // Idle chats move to the new account at once and keep their conversation; a busy one
    // finishes its turn on the old account first.
    const chats = useClaudeChatStore.getState()
    for (const [tabId, chat] of Object.entries(chats.chats)) {
      if (chat.generation !== null && !chat.busy) void chats.restart(tabId)
    }
  },

  add: async (label) => {
    const account = await claudeAccountAdd(label)
    set({ accounts: [...get().accounts, account] })
    return account
  },

  signIn: async (id) => {
    set({ signingIn: id })
    try {
      return await claudeAccountLogin(id)
    } finally {
      set({ signingIn: null })
      await get().refresh()
    }
  },

  remove: async (id) => {
    await claudeAccountRemove(id)
    await get().refresh()
    void loadClaudeUsage(true)
  },
}))

/** Loads the account list once; launches wait for it so they pick the active account. */
export function ensureClaudeAccounts(): Promise<void> {
  if (useClaudeAccountsStore.getState().loaded) return Promise.resolve()
  loading ??= useClaudeAccountsStore
    .getState()
    .refresh()
    .catch(() => undefined)
  return loading
}

/** `CLAUDE_CONFIG_DIR` for a Claude terminal on the active account; empty for the default. */
export async function claudeAccountEnv(
  command: string | null | undefined,
): Promise<Record<string, string>> {
  if (command !== 'claude') return {}
  await ensureClaudeAccounts()
  const active = useClaudeAccountsStore.getState().accounts.find((account) => account.active)
  return active && active.id !== DEFAULT_CLAUDE_ACCOUNT && active.configDir
    ? { CLAUDE_CONFIG_DIR: active.configDir }
    : {}
}
