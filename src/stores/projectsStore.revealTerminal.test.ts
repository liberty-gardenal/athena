import { afterEach, describe, expect, it } from 'vitest'

import { makeDefaultTerminal, newContainer } from '../lib/terminalFactory'
import type { Project, WorkspaceTab } from '../lib/types'
import { useProjectsStore } from './projectsStore'

// Clicking a pane in the sidebar goes back to the tab that already shows it, alone or split,
// instead of rebuilding the project tab; only a pane no tab shows gets a tab of its own.

const PROJECT_ID = 'reveal-project'

function terminal(name: string) {
  return makeDefaultTerminal({ name, cwd: '/tmp', firstTab: { type: 'shell', cwd: '/tmp' } })
}

function tab(id: string, paneIds: string[], updatedAt: number): WorkspaceTab {
  return {
    id,
    kind: paneIds.length > 1 ? 'composition' : 'terminal',
    sourceId: paneIds.length > 1 ? undefined : paneIds[0],
    sourceProjectId: paneIds.length > 1 ? undefined : PROJECT_ID,
    label: id,
    snapshot: {
      containers: [newContainer(PROJECT_ID, paneIds, 'auto')],
      activeProjectId: PROJECT_ID,
      activeGroupId: null,
      focusedTerminalId: paneIds[0],
      workspaceFlat: false,
      fullscreenContainerId: null,
    },
    createdAt: 1,
    updatedAt,
  }
}

function setup() {
  const a = terminal('A')
  const b = terminal('B')
  const c = terminal('C')
  const d = terminal('D')
  const project: Project = {
    id: PROJECT_ID,
    name: 'Reveal',
    groupId: null,
    terminals: [a, b, c, d],
    layoutMode: 'auto',
    collapsed: false,
    createdAt: 1,
  }
  const tabs = [
    tab('solo-b', [b.id], 1),
    tab('split-ab', [a.id, b.id], 2),
    tab('solo-c', [c.id], 3),
  ]
  useProjectsStore.setState({
    projects: [project],
    workspace: {
      ...useProjectsStore.getState().workspace,
      containers: tabs[2].snapshot.containers,
      tabs,
      activeTabId: 'solo-c',
      history: [],
      historyIndex: -1,
    },
  })
  return { a, b, c, d }
}

describe('revealTerminal', () => {
  afterEach(() => {
    useProjectsStore.setState({
      projects: [],
      workspace: {
        ...useProjectsStore.getState().workspace,
        containers: [],
        tabs: [],
        activeTabId: null,
        history: [],
        historyIndex: -1,
      },
    })
  })

  it('goes back to the tab that shows the pane and keeps its split', () => {
    const { a, b } = setup()
    useProjectsStore.getState().revealTerminal(PROJECT_ID, a.id)
    const { workspace } = useProjectsStore.getState()
    expect(workspace.activeTabId).toBe('split-ab')
    expect(workspace.containers[0].paneIds).toEqual([a.id, b.id])
    expect(workspace.focusedTerminalId).toBe(a.id)
    expect(workspace.tabs).toHaveLength(3)
  })

  it('prefers the most recently visited of the tabs that show it', () => {
    const { b } = setup()
    const store = useProjectsStore.getState()
    store.activateWorkspaceTab('solo-b')
    store.activateWorkspaceTab('solo-c')
    useProjectsStore.getState().revealTerminal(PROJECT_ID, b.id)
    expect(useProjectsStore.getState().workspace.activeTabId).toBe('solo-b')
  })

  it('stays in the current tab when the pane is already there', () => {
    const { c } = setup()
    useProjectsStore.getState().revealTerminal(PROJECT_ID, c.id)
    expect(useProjectsStore.getState().workspace.activeTabId).toBe('solo-c')
  })

  it('opens a pane no tab shows alone in a new tab', () => {
    const { d } = setup()
    useProjectsStore.getState().revealTerminal(PROJECT_ID, d.id)
    const { workspace } = useProjectsStore.getState()
    const active = workspace.tabs.find((item) => item.id === workspace.activeTabId)
    expect(active?.kind).toBe('terminal')
    expect(active?.sourceId).toBe(d.id)
    expect(workspace.containers.flatMap((container) => container.paneIds)).toEqual([d.id])
  })

  it('splits the current tab with the previous one', () => {
    const { b, c } = setup()
    const store = useProjectsStore.getState()
    store.activateWorkspaceTab('solo-b')
    store.activateWorkspaceTab('solo-c')
    expect(useProjectsStore.getState().splitWithPreviousTab()).toBe(true)
    const { workspace } = useProjectsStore.getState()
    expect(workspace.activeTabId).toBe('solo-c')
    expect(new Set(workspace.containers.flatMap((container) => container.paneIds))).toEqual(
      new Set([c.id, b.id]),
    )
  })
})
