import { describe, expect, it } from 'vitest'

import {
  DEFAULT_PREFERENCES,
  type Preferences,
  type Project,
  type WorkspaceHistoryEntry,
  type WorkspaceTab,
  type WorkspaceViewSnapshot,
} from './types'
import {
  captureWorkspaceSnapshot,
  cloneWorkspaceSnapshot,
  compositionLabel,
  findTabShowingTerminal,
  MAX_WORKSPACE_HISTORY,
  previousWorkspaceTab,
  pushWorkspaceHistory,
  sanitizeWorkspaceSnapshot,
} from './workspaceNavigation'

const preferences: Preferences = {
  ...DEFAULT_PREFERENCES,
  onboardingDone: true,
  accountCreated: true,
  discordRichPresenceEnabled: false,
}

const projects: Project[] = [
  {
    id: 'project-a',
    name: 'Project A',
    groupId: null,
    terminals: [
      {
        id: 'terminal-a',
        name: 'Terminal A',
        cwd: 'C:\\a',
        tabs: [],
        activeTabId: '',
        disabled: false,
        laneVisible: null,
      },
    ],
    layoutMode: 'auto',
    collapsed: false,
    createdAt: 1,
  },
]

function snapshot(projectId = 'project-a', terminalId = 'terminal-a'): WorkspaceViewSnapshot {
  return captureWorkspaceSnapshot({
    containers: [
      {
        projectId,
        paneIds: [terminalId],
        size: 1,
        internalLayout: 'auto',
        collapsed: false,
      },
    ],
    activeProjectId: projectId,
    activeGroupId: null,
    focusedTerminalId: terminalId,
    preferences,
  })
}

describe('workspaceNavigation', () => {
  it('pushWorkspaceHistory truncates the forward branch', () => {
    const a = snapshot()
    const first = pushWorkspaceHistory([], -1, {
      id: 'h1',
      tabId: 'tab-a',
      label: 'A',
      snapshot: a,
      visitedAt: 1,
    })
    const second = pushWorkspaceHistory(first.history, first.historyIndex, {
      id: 'h2',
      tabId: 'tab-b',
      label: 'B',
      snapshot: a,
      visitedAt: 2,
    })
    const branched = pushWorkspaceHistory(second.history, 0, {
      id: 'h3',
      tabId: 'tab-c',
      label: 'C',
      snapshot: a,
      visitedAt: 3,
    })

    expect(branched.history.map((entry) => entry.id)).toEqual(['h1', 'h3'])
    expect(branched.historyIndex).toBe(1)
  })

  it('history keeps only the latest configured entries', () => {
    let history: ReturnType<typeof pushWorkspaceHistory> = { history: [], historyIndex: -1 }
    for (let index = 0; index < MAX_WORKSPACE_HISTORY + 5; index += 1) {
      history = pushWorkspaceHistory(history.history, history.historyIndex, {
        id: `h${index}`,
        tabId: 'tab-a',
        label: 'A',
        snapshot: snapshot(),
        visitedAt: index,
      })
    }
    expect(history.history.length).toBe(MAX_WORKSPACE_HISTORY)
    expect(history.history[0].id).toBe('h5')
  })

  it('sanitizeWorkspaceSnapshot removes missing projects and terminals', () => {
    const dirty = snapshot('project-a', 'missing-terminal')
    dirty.containers.push({
      projectId: 'missing-project',
      paneIds: ['anything'],
      size: 1,
      internalLayout: 'auto',
      collapsed: false,
    })

    const clean = sanitizeWorkspaceSnapshot(dirty, projects)
    expect(clean.containers).toEqual([])
    expect(clean.activeProjectId).toBeNull()
    expect(clean.focusedTerminalId).toBeNull()
  })

  it('snapshots are deep-cloned and composition labels include item count', () => {
    const original = snapshot()
    const cloned = cloneWorkspaceSnapshot(original)
    cloned.containers[0].paneIds.push('terminal-b')

    expect(original.containers[0].paneIds).toEqual(['terminal-a'])
    expect(compositionLabel(cloned, projects)).toBe('Project A + 1')
  })
})

function tab(id: string, paneIds: string[], updatedAt = 1): WorkspaceTab {
  const base = snapshot()
  return {
    id,
    kind: paneIds.length > 1 ? 'composition' : 'terminal',
    label: id,
    snapshot: { ...base, containers: [{ ...base.containers[0], paneIds }] },
    createdAt: 1,
    updatedAt,
  }
}

function visit(tabId: string, visitedAt: number): WorkspaceHistoryEntry {
  return { id: `${tabId}-${visitedAt}`, tabId, label: tabId, snapshot: snapshot(), visitedAt }
}

describe('findTabShowingTerminal', () => {
  const solo = tab('solo', ['b'])
  const split = tab('split', ['a', 'b'])
  const other = tab('other', ['c'])

  it('returns the most recently visited tab that shows the pane, solo or split', () => {
    const tabs = [solo, split, other]
    expect(
      findTabShowingTerminal(tabs, [visit('solo', 1), visit('split', 5)], 'project-a', 'b')?.id,
    ).toBe('split')
    expect(
      findTabShowingTerminal(tabs, [visit('split', 1), visit('solo', 5)], 'project-a', 'b')?.id,
    ).toBe('solo')
  })

  it('skips the excluded tab and other projects, and returns null when nothing shows it', () => {
    expect(findTabShowingTerminal([solo, split], [], 'project-a', 'b', 'split')?.id).toBe('solo')
    expect(findTabShowingTerminal([solo], [], 'project-b', 'b')).toBeNull()
    expect(findTabShowingTerminal([other], [], 'project-a', 'b')).toBeNull()
  })
})

describe('previousWorkspaceTab', () => {
  const tabs = [tab('a', ['a'], 3), tab('b', ['b'], 2), tab('c', ['c'], 1)]

  it('walks the history back to the last other tab that still exists', () => {
    const history = [visit('c', 1), visit('gone', 2), visit('b', 3), visit('a', 4)]
    expect(previousWorkspaceTab(tabs, history, 3, 'a')?.id).toBe('b')
    expect(previousWorkspaceTab(tabs, history.slice(0, 2).concat(visit('a', 4)), 2, 'a')?.id).toBe(
      'c',
    )
  })

  it('falls back to the most recently updated other tab without history', () => {
    expect(previousWorkspaceTab(tabs, [], -1, 'a')?.id).toBe('b')
    expect(previousWorkspaceTab([tabs[0]], [], -1, 'a')).toBeNull()
  })
})
