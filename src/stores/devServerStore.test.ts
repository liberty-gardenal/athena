import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { listRunScripts, writePty } from '../lib/tauri'
import { EMPTY_PROJECTS_FILE } from '../lib/types'
import { useDevServerStore } from './devServerStore'
import { useProjectsStore } from './projectsStore'

const activity = new Map<string, (chunk: string) => void>()

vi.mock('../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/tauri')>()),
  saveProjectsFile: vi.fn(async () => undefined),
  listRunScripts: vi.fn(async () => ({
    manager: 'pnpm',
    scripts: [
      { name: 'build', command: 'astro build' },
      { name: 'dev', command: 'astro dev' },
    ],
  })),
  listenPtyActivity: vi.fn(async (id: string, handler: (chunk: string) => void) => {
    activity.set(id, handler)
    return () => activity.delete(id)
  }),
  listenPtyExit: vi.fn(async () => () => undefined),
  writePty: vi.fn(async () => undefined),
  openInBrowser: vi.fn(async () => undefined),
}))
vi.mock('../lib/terminalLifecycle', () => ({ cleanupPtys: vi.fn() }))

function project() {
  return useProjectsStore.getState().createProject({ name: 'Site', defaultCwd: '/code/site' })
}

function spawn(projectId: string, ptyId: string) {
  const server = useDevServerStore.getState().servers[projectId]
  const terminal = useProjectsStore
    .getState()
    .projects.find((p) => p.id === projectId)
    ?.terminals.find((term) => term.id === server.terminalId)
  useProjectsStore
    .getState()
    .setSubTabPtyId(projectId, terminal!.id, terminal!.tabs[0].id, ptyId)
}

beforeEach(() => {
  vi.useFakeTimers()
  activity.clear()
  vi.mocked(writePty).mockClear()
  useProjectsStore.setState({ ...structuredClone(EMPTY_PROJECTS_FILE), hydrated: true })
  useProjectsStore.setState((state) => ({
    preferences: {
      ...state.preferences,
      enabledFeatures: { ...state.preferences.enabledFeatures, browser: true },
    },
  }))
  useDevServerStore.setState({ servers: {} })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('dev server run', () => {
  it('runs the dev script in a shell and opens the address it prints', async () => {
    const { id } = project()
    await useDevServerStore.getState().start(id)
    expect(listRunScripts).toHaveBeenCalledWith('/code/site')
    expect(useDevServerStore.getState().servers[id].status).toBe('starting')

    spawn(id, 'pty-1')
    await vi.advanceTimersByTimeAsync(0)
    activity.get('pty-1')!('~/code/site $ ')
    expect(writePty).toHaveBeenCalledWith('pty-1', 'pnpm dev\r')

    activity.get('pty-1')!('  ┃ Local    http://localhost:4321/\r\n')
    const server = useDevServerStore.getState().servers[id]
    expect(server.status).toBe('running')
    expect(server.url).toBe('http://localhost:4321/')
    const preview = useProjectsStore
      .getState()
      .projects.find((p) => p.id === id)
      ?.terminals.find((term) => term.id === server.previewId)
    expect(preview?.url).toBe('http://localhost:4321/')
  })

  it('types the command after a quiet shell and stops with Ctrl+C', async () => {
    const { id } = project()
    await useDevServerStore.getState().start(id, 'build')
    expect(useProjectsStore.getState().projects.find((p) => p.id === id)?.runScript).toBe('build')
    spawn(id, 'pty-2')
    await vi.advanceTimersByTimeAsync(1_600)
    expect(writePty).toHaveBeenCalledWith('pty-2', 'pnpm build\r')

    await useDevServerStore.getState().stop(id)
    expect(writePty).toHaveBeenLastCalledWith('pty-2', '\x03')
    expect(useDevServerStore.getState().servers[id].status).toBe('stopped')
  })
})
