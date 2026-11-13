/**
 * Athena's own actions for the ⌘K palette: start a chat with any agent, switch the Claude account,
 * run the project, open Hermes, turn the phone remote on… Each one calls the store action the UI
 * already uses, so the palette is a second door to the same rooms, never a second implementation.
 */

import {
  Brain,
  Cloud,
  Columns2,
  Cpu,
  Feather,
  FolderPlus,
  Gauge,
  Globe2,
  History,
  Home,
  KeyRound,
  type LucideIcon,
  MessageSquarePlus,
  Minimize2,
  Palette,
  Play,
  Plug,
  Puzzle,
  QrCode,
  RefreshCw,
  Settings,
  Square,
  SquareArrowOutUpRight,
  Terminal,
  UserRound,
} from 'lucide-react'

import { useBrainStore } from '../stores/brainStore'
import { useClaudeAccountsStore } from '../stores/claudeAccountsStore'
import { ASSISTANT_CHAT_ID, CHAT_AGENT_NAMES, useClaudeChatStore } from '../stores/claudeChatStore'
import { useDevServerStore } from '../stores/devServerStore'
import { selectActiveProject, useProjectsStore } from '../stores/projectsStore'
import { useUiStore } from '../stores/uiStore'
import { requestChatConversation } from './claudeChat/conversationEvents'
import type { MessageKey, TFunction } from './i18n'
import { DEFAULT_CLAUDE_ACCOUNT } from './tauri'
import { getProjectDefaultCwd } from './terminalFactory'
import { AGENT_TYPE_LABELS, type BuiltinAgentType } from './types'

export type CommandSection = 'chat' | 'account' | 'project' | 'hermes' | 'brain' | 'remote' | 'app'

export type AppCommand = {
  id: string
  section: CommandSection
  label: string
  /** Second line: where the action lands or what it is about. */
  detail?: string
  /** Extra words the search matches besides the label. */
  keywords?: string
  /** As `formatShortcut` reads it, e.g. `Ctrl+T`. */
  shortcut?: string
  icon: LucideIcon
  /** Offered before any search, in this order, when the palette opens. */
  suggested?: number
  run: () => void | Promise<void>
}

const SECTION_LABEL: Record<CommandSection, MessageKey> = {
  chat: 'commands.sectionChat',
  account: 'commands.sectionAccount',
  project: 'commands.sectionProject',
  hermes: 'commands.sectionHermes',
  brain: 'commands.sectionBrain',
  remote: 'commands.sectionRemote',
  app: 'commands.sectionApp',
}

export function commandSectionLabel(t: TFunction, section: CommandSection): string {
  return t(SECTION_LABEL[section])
}

/** Agents a palette row can start a chat with, in the order they are offered. */
const CHAT_STARTERS: BuiltinAgentType[] = [
  'claude',
  'hermes',
  'grok',
  'antigravity',
  'kimi',
  'codex',
]

function fold(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
}

/**
 * How well `query` fits `text`: 3 starts with it, 2 contains it, 1.5 every word of the query
 * starts a word of the text, 1 the letters appear in order, 0 no match. Accents never matter.
 */
export function matchScore(query: string, text: string): number {
  const q = fold(query).trim()
  if (!q) return 1
  const haystack = fold(text)
  if (haystack.startsWith(q)) return 3
  if (haystack.includes(q)) return 2
  const words = haystack.split(/[\s/._-]+/)
  const tokens = q.split(/\s+/)
  if (tokens.every((token) => words.some((word) => word.startsWith(token)))) return 1.5
  let i = 0
  for (const char of haystack) if (char === q[i]) i += 1
  return i === q.length ? 1 : 0
}

/** The current tab's chat id, when the focused pane is a chat the store knows. */
export function activeChatId(): string | null {
  const ui = useUiStore.getState()
  if (ui.activeView === 'assistant') return ASSISTANT_CHAT_ID
  const active = ui.activeTerminal
  if (!active) return null
  const project = useProjectsStore.getState().projects.find((p) => p.id === active.projectId)
  const terminal = project?.terminals.find((term) => term.id === active.terminalId)
  const tabId = terminal?.activeTabId ?? terminal?.tabs[0]?.id
  return tabId && useClaudeChatStore.getState().chats[tabId] ? tabId : null
}

/** Shows the pane (in the tab that already has it, when one does) and gives it the keyboard. */
function showTerminal(projectId: string, terminalId: string): void {
  useProjectsStore.getState().revealTerminal(projectId, terminalId)
  const ui = useUiStore.getState()
  ui.setActiveTerminal(projectId, terminalId)
  ui.setActiveView('workspace')
  ui.requestPaneFocus(terminalId)
}

/** Builds the actions that make sense right now; call it each time the palette opens. */
export function appCommands(t: TFunction): AppCommand[] {
  const projectsState = useProjectsStore.getState()
  const { projects, preferences } = projectsState
  const project = selectActiveProject(projectsState) ?? projects[0] ?? null
  const ui = useUiStore.getState()
  const openModal = ui.openModal_
  const out: AppCommand[] = []

  // ---- chats ----
  for (const type of CHAT_STARTERS) {
    if (preferences.enabledAgents[type] === false) continue
    const name = CHAT_AGENT_NAMES[type as keyof typeof CHAT_AGENT_NAMES] ?? AGENT_TYPE_LABELS[type]
    out.push({
      id: `chat:${type}`,
      section: 'chat',
      label: t('commands.newChatWith', { agent: name }),
      detail: project ? project.name : t('commands.needsProject'),
      keywords: `${AGENT_TYPE_LABELS[type]} ${type} novo chat new terminal`,
      icon: MessageSquarePlus,
      suggested: type === 'claude' ? 1 : undefined,
      run: async () => {
        if (!project) {
          if (type === 'hermes') ui.setActiveView('assistant')
          else openModal('newProject')
          return
        }
        const cwd = getProjectDefaultCwd(project, projects)
        const terminal = await projectsState.createAgentTerminal(project.id, {
          name: AGENT_TYPE_LABELS[type],
          cwd,
          firstTab: { type, cwd },
        })
        showTerminal(project.id, terminal.id)
      },
    })
  }
  out.push({
    id: 'chat:newTerminal',
    section: 'chat',
    label: t('commands.newTerminal'),
    detail: project?.name,
    shortcut: 'Ctrl+T',
    icon: Terminal,
    run: () =>
      project ? openModal('newTerminal', { projectId: project.id }) : openModal('newProject'),
  })

  // ---- the chat in front ----
  const chatId = activeChatId()
  const chat = chatId ? useClaudeChatStore.getState().chats[chatId] : null
  if (chatId && chat) {
    if (chat.busy) {
      out.push({
        id: 'chat:interrupt',
        section: 'chat',
        label: t('commands.interrupt'),
        shortcut: 'Esc',
        icon: Square,
        suggested: 0,
        run: () => useClaudeChatStore.getState().interrupt(chatId),
      })
    }
    if (chatId !== ASSISTANT_CHAT_ID) {
      if (!chat.busy) {
        out.push({
          id: 'chat:newConversation',
          section: 'chat',
          label: t('claudeChat.newConversation'),
          detail: t('commands.newConversationDetail'),
          keywords: 'nova conversa new conversation clear limpar contexto context',
          shortcut: 'Ctrl+N',
          icon: MessageSquarePlus,
          run: () => requestChatConversation(chatId, 'new'),
        })
      }
      if (chat.agent === 'claude') {
        out.push({
          id: 'chat:pastConversations',
          section: 'chat',
          label: t('claudeChat.pastConversations'),
          keywords: 'historico history conversas anteriores resume retomar',
          shortcut: 'Ctrl+Shift+O',
          icon: History,
          run: () => requestChatConversation(chatId, 'history'),
        })
      }
      if (chat.agent === 'claude' || chat.agent === 'codex') {
        out.push({
          id: 'chat:mcpServers',
          section: 'chat',
          label: t('claudeChat.mcpPanel.title'),
          detail: t('claudeChat.mcpPanel.commandDescription'),
          keywords: 'mcp servers servidores conexoes connections autenticar authenticate login',
          icon: Plug,
          run: () => requestChatConversation(chatId, 'mcp'),
        })
      }
    }
    if (!chat.busy && chat.agent === 'claude') {
      out.push({
        id: 'chat:compact',
        section: 'chat',
        label: t('commands.compact'),
        detail: t('claudeChat.compactNow'),
        icon: Minimize2,
        run: () => useClaudeChatStore.getState().compact(chatId),
      })
    }
  }

  // ---- tabs and splits ----
  if (projectsState.workspace.tabs.length > 1 && projectsState.workspace.activeTabId) {
    out.push({
      id: 'tabs:splitPrevious',
      section: 'project',
      label: t('commands.splitWithPrevious'),
      detail: t('commands.splitWithPreviousDetail'),
      keywords: 'split dividir tela lado a lado side by side juntar abas',
      shortcut: 'Ctrl+\\',
      icon: Columns2,
      run: () => {
        if (useProjectsStore.getState().splitWithPreviousTab()) ui.setActiveView('workspace')
      },
    })
  }
  const focused = ui.activeTerminal
  if (focused) {
    out.push({
      id: 'tabs:openAlone',
      section: 'project',
      label: t('commands.openPaneAlone'),
      detail: t('commands.openPaneAloneDetail'),
      keywords: 'unsplit separar sozinha alone own tab aba propria',
      shortcut: 'Ctrl+Shift+\\',
      icon: SquareArrowOutUpRight,
      run: () => {
        useProjectsStore.getState().openTerminalWorkspace(focused.projectId, focused.terminalId)
        ui.setActiveView('workspace')
        ui.requestPaneFocus(focused.terminalId)
      },
    })
  }

  // ---- Claude accounts ----
  const accounts = useClaudeAccountsStore.getState().accounts
  for (const account of accounts) {
    if (account.active || !account.loggedIn) continue
    const name =
      account.label ||
      account.email ||
      (account.id === DEFAULT_CLAUDE_ACCOUNT
        ? t('claudeAccounts.main')
        : t('claudeAccounts.unnamed'))
    out.push({
      id: `account:${account.id}`,
      section: 'account',
      label: t('commands.useAccount', { name }),
      detail: account.subscription ?? undefined,
      keywords: 'claude conta account trocar switch',
      icon: UserRound,
      suggested: 3,
      run: () => useClaudeAccountsStore.getState().setActive(account.id),
    })
  }
  out.push({
    id: 'account:manage',
    section: 'account',
    label: t('claudeChat.manageAccounts'),
    icon: KeyRound,
    run: () => openModal('preferences', { category: 'agentAccounts' }),
  })

  // ---- project ----
  if (project) {
    const server = useDevServerStore.getState().servers[project.id]
    const running = server && server.status !== 'stopped'
    if (running) {
      out.push({
        id: 'project:stop',
        section: 'project',
        label: t('devServer.stop'),
        detail: `${project.name} · ${server.command}`,
        icon: Square,
        suggested: 4,
        run: () => useDevServerStore.getState().stop(project.id),
      })
      if (server.url) {
        out.push({
          id: 'project:preview',
          section: 'project',
          label: t('devServer.openPreview', { url: server.url }),
          detail: project.name,
          icon: Globe2,
          suggested: 2,
          run: () => useDevServerStore.getState().openPreview(project.id),
        })
      }
    } else {
      out.push({
        id: 'project:run',
        section: 'project',
        label: t('commands.runProject'),
        detail: project.name,
        keywords: 'run dev server rodar npm',
        icon: Play,
        suggested: 5,
        run: () => useDevServerStore.getState().start(project.id),
      })
    }
  }
  out.push({
    id: 'project:new',
    section: 'project',
    label: t('ui.sidebar.newProject'),
    icon: FolderPlus,
    run: () => openModal('newProject'),
  })

  // ---- Hermes ----
  out.push(
    {
      id: 'hermes:open',
      section: 'hermes',
      label: t('hermesAssistant.open'),
      icon: Feather,
      suggested: 6,
      run: () => ui.setActiveView('assistant'),
    },
    {
      id: 'hermes:where',
      section: 'hermes',
      label: t('hermesAssistant.settings'),
      detail:
        preferences.hermesServerLabel || preferences.hermesSshHost || t('hermesAssistant.local'),
      icon: Cpu,
      run: () => openModal('preferences', { category: 'agentAccounts' }),
    },
  )

  // ---- second brain ----
  if (preferences.enabledFeatures.secondBrain) {
    out.push(
      {
        id: 'brain:open',
        section: 'brain',
        label: t('brain.open'),
        keywords: t('brain.keywords'),
        icon: Brain,
        suggested: 7,
        run: () => ui.setActiveView('brain'),
      },
      {
        id: 'brain:reindex',
        section: 'brain',
        label: t('brain.reindexCommand'),
        icon: RefreshCw,
        run: async () => {
          ui.setActiveView('brain')
          await useBrainStore.getState().open()
          await useBrainStore.getState().reindex()
        },
      },
    )
  }

  // ---- phone remote ----
  const cloudRemote = preferences.cloudRemote === true
  out.push(
    {
      id: 'remote:toggle',
      section: 'remote',
      label: cloudRemote ? t('commands.remoteOff') : t('commands.remoteOn'),
      detail: t('cloudRemote.title'),
      keywords: 'celular phone remoto remote nuvem cloud',
      icon: Cloud,
      run: () => projectsState.setPreferences({ cloudRemote: !cloudRemote }),
    },
    {
      id: 'remote:qr',
      section: 'remote',
      label: t('cloudRemote.pair'),
      detail: t('cloudRemote.title'),
      keywords: 'qr code celular phone parear pair',
      icon: QrCode,
      run: () => openModal('preferences', { category: 'remoteControl' }),
    },
  )

  // ---- app ----
  out.push(
    {
      id: 'app:home',
      section: 'app',
      label: t('ui.sidebar.home'),
      shortcut: 'Ctrl+Shift+H',
      icon: Home,
      run: () => ui.setActiveView('home'),
    },
    {
      id: 'app:preferences',
      section: 'app',
      label: t('menu.preferences'),
      icon: Settings,
      run: () => openModal('preferences'),
    },
    {
      id: 'app:usage',
      section: 'app',
      label: t('commands.usage'),
      icon: Gauge,
      run: () => openModal('aiUsage'),
    },
    {
      id: 'app:recentChats',
      section: 'app',
      label: t('commands.recentChats'),
      icon: History,
      run: () => openModal('recentChats'),
    },
    {
      id: 'app:mcp',
      section: 'app',
      label: t('commands.mcp'),
      icon: Plug,
      run: () => openModal('mcpManager'),
    },
    {
      id: 'app:plugins',
      section: 'app',
      label: t('commands.plugins'),
      icon: Puzzle,
      run: () => openModal('pluginMarketplace'),
    },
    {
      id: 'app:theme',
      section: 'app',
      label: t('commands.theme'),
      icon: Palette,
      run: () => openModal('themePicker'),
    },
  )
  return out
}

/** The rows offered before any search: the suggested ones, in their order. */
export function suggestedCommands(commands: AppCommand[]): AppCommand[] {
  return commands
    .filter((command) => command.suggested !== undefined)
    .sort((a, b) => (a.suggested ?? 0) - (b.suggested ?? 0))
}
