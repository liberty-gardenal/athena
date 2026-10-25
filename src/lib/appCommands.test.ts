import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useClaudeAccountsStore } from '../stores/claudeAccountsStore'
import { useDevServerStore } from '../stores/devServerStore'
import { useProjectsStore } from '../stores/projectsStore'
import { useUiStore } from '../stores/uiStore'
import { appCommands, matchScore, suggestedCommands } from './appCommands'
import { getLocale, translate } from './i18n'
import { EMPTY_PROJECTS_FILE } from './types'

vi.mock('./tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tauri')>()),
  saveProjectsFile: vi.fn(async () => undefined),
}))
vi.mock('./terminalLifecycle', () => ({ cleanupPtys: vi.fn() }))

const t = (key: Parameters<typeof translate>[1], params?: Record<string, string>) =>
  translate(getLocale(), key, params)

beforeEach(() => {
  useProjectsStore.setState({ ...structuredClone(EMPTY_PROJECTS_FILE), hydrated: true })
  useDevServerStore.setState({ servers: {} })
  useClaudeAccountsStore.setState({
    accounts: [
      {
        id: 'default',
        label: '',
        configDir: null,
        active: true,
        loggedIn: true,
        email: 'a@x',
        subscription: 'pro',
      },
      {
        id: 'acc-2',
        label: 'Higrow',
        configDir: '/x',
        active: false,
        loggedIn: true,
        email: null,
        subscription: 'max',
      },
      {
        id: 'acc-3',
        label: 'Old',
        configDir: '/y',
        active: false,
        loggedIn: false,
        email: null,
        subscription: null,
      },
    ],
  })
})

describe('matchScore', () => {
  it('ranks prefix over substring over word starts over scattered letters, ignoring accents', () => {
    expect(matchScore('novo', 'Novo chat com Claude')).toBe(3)
    expect(matchScore('claude', 'Novo chat com Claude')).toBe(2)
    expect(matchScore('no cl', 'Novo chat com Claude')).toBe(1.5)
    expect(matchScore('nvcc', 'Novo chat com Claude')).toBe(1)
    expect(matchScore('acoes', 'Ações do app')).toBe(3)
    expect(matchScore('xyz', 'Novo chat com Claude')).toBe(0)
    expect(matchScore('', 'anything')).toBe(1)
  })
})

describe('appCommands', () => {
  it('offers a chat with every enabled agent in the active project, and Run when nothing runs', () => {
    useProjectsStore.getState().createProject({ name: 'Site', defaultCwd: '/code/site' })
    useProjectsStore.getState().setAgentEnabled('kimi', false)
    const ids = appCommands(t).map((c) => c.id)
    expect(ids).toEqual(
      expect.arrayContaining(['chat:claude', 'chat:hermes', 'chat:grok', 'project:run']),
    )
    expect(ids).not.toContain('chat:kimi')
    expect(ids).not.toContain('project:stop')
  })

  it('lists the other signed-in Claude accounts and switches to one', async () => {
    const setActive = vi.fn(async () => undefined)
    useClaudeAccountsStore.setState({ setActive })
    const commands = appCommands(t)
    const accountRows = commands.filter(
      (c) => c.section === 'account' && c.id.startsWith('account:acc'),
    )
    expect(accountRows.map((c) => c.id)).toEqual(['account:acc-2'])
    await accountRows[0].run()
    expect(setActive).toHaveBeenCalledWith('acc-2')
  })

  it('opens the Hermes assistant and puts suggested rows in their order', () => {
    const commands = appCommands(t)
    commands.find((c) => c.id === 'hermes:open')?.run()
    expect(useUiStore.getState().activeView).toBe('assistant')
    const suggested = suggestedCommands(commands).map((c) => c.id)
    expect(suggested[0]).toBe('chat:claude')
    expect(suggested).toContain('hermes:open')
  })

  it('offers the Second Brain only when it is on', () => {
    expect(appCommands(t).some((c) => c.section === 'brain')).toBe(false)
    const { preferences } = useProjectsStore.getState()
    useProjectsStore.setState({
      preferences: {
        ...preferences,
        enabledFeatures: { ...preferences.enabledFeatures, secondBrain: true },
      },
    })
    const commands = appCommands(t)
    commands.find((c) => c.id === 'brain:open')?.run()
    expect(useUiStore.getState().activeView).toBe('brain')
    expect(commands.map((c) => c.id)).toContain('brain:reindex')
  })

  it('turns the phone remote on and off', () => {
    appCommands(t)
      .find((c) => c.id === 'remote:toggle')
      ?.run()
    expect(useProjectsStore.getState().preferences.cloudRemote).toBe(true)
    expect(appCommands(t).find((c) => c.id === 'remote:toggle')?.label).toBe(
      t('commands.remoteOff'),
    )
  })
})
