import { describe, expect, it } from 'vitest'

import {
  DEFAULT_PREFERENCES,
  DEFAULT_TERMINAL_FONT_FAMILY,
  EMPTY_PROJECTS_FILE,
  type Project,
} from '../lib/types'
import {
  migrate,
  normalizePreferences,
  normalizeTodos,
  withoutOrchestration,
} from './projectsStore.migrations'

describe('preference normalization', () => {
  it('preserves persisted sidebar visibility and widths', () => {
    const preferences = normalizePreferences({
      ...DEFAULT_PREFERENCES,
      leftSidebarVisible: false,
      rightSidebarVisible: true,
      leftSidebarWidth: 337,
      rightSidebarWidth: 391,
    })

    expect(preferences).toMatchObject({
      leftSidebarVisible: false,
      rightSidebarVisible: true,
      leftSidebarWidth: 337,
      rightSidebarWidth: 391,
    })
  })

  it('starts experimental agent workers in ask mode for new and existing profiles', () => {
    expect(DEFAULT_PREFERENCES.experimentalAgentPermissionMode).toBe('ask')
    expect(normalizePreferences({}).experimentalAgentPermissionMode).toBe('ask')
    expect(
      normalizePreferences({
        ...DEFAULT_PREFERENCES,
        experimentalAgentPermissionMode: 'yolo' as never,
      }).experimentalAgentPermissionMode,
    ).toBe('ask')
  })

  it('keeps a chosen bypass mode for experimental agent workers', () => {
    expect(
      normalizePreferences({ ...DEFAULT_PREFERENCES, experimentalAgentPermissionMode: 'bypass' })
        .experimentalAgentPermissionMode,
    ).toBe('bypass')
  })

  it('backfills the shell and terminal font of a file saved before they existed', () => {
    const preferences = normalizePreferences({})

    expect(preferences.shellPath).toBeNull()
    expect(preferences.terminalFontFamily).toBe(DEFAULT_TERMINAL_FONT_FAMILY)
  })

  it('keeps a configured shell and trims it', () => {
    const preferences = normalizePreferences({
      ...DEFAULT_PREFERENCES,
      shellPath: '  C:\\Program Files\\PowerShell\\7\\pwsh.exe  ',
      terminalFontFamily: '  CaskaydiaCove Nerd Font  ',
    })

    expect(preferences.shellPath).toBe('C:\\Program Files\\PowerShell\\7\\pwsh.exe')
    expect(preferences.terminalFontFamily).toBe('CaskaydiaCove Nerd Font')
  })

  it('falls back when the shell or the font was cleared to a blank string', () => {
    const preferences = normalizePreferences({
      ...DEFAULT_PREFERENCES,
      shellPath: '   ',
      terminalFontFamily: '',
    })

    expect(preferences.shellPath).toBeNull()
    expect(preferences.terminalFontFamily).toBe(DEFAULT_TERMINAL_FONT_FAMILY)
  })

  it('disables legacy automatic parking preferences', () => {
    const preferences = normalizePreferences({
      ...DEFAULT_PREFERENCES,
      resourcePolicy: {
        ...DEFAULT_PREFERENCES.resourcePolicy,
        mode: 'smart-lru',
        automaticParkingOptIn: true,
      },
    })

    expect(preferences.resourcePolicy).toMatchObject({
      mode: 'manual',
      automaticParkingOptIn: false,
    })
  })

  // Orchestration settings (#254).
  it('drops the removed orchestration board from saved projects', () => {
    const project = {
      id: 'p',
      name: 'Site',
      groupId: null,
      layoutMode: 'auto',
      collapsed: false,
      createdAt: 0,
      terminals: [
        { id: 'planner', name: 'claude', cwd: '/s', tabs: [] },
        { id: 'board', name: 'Orchestration', cwd: '/s', tabs: [], kind: 'orchestrator' },
      ],
      paneGroups: [
        { id: 'g1', paneIds: ['planner', 'board'], kind: 'orchestration' },
        { id: 'g2', paneIds: ['a', 'b'] },
      ],
    } as unknown as Project
    const cleaned = withoutOrchestration(project)
    expect(cleaned.terminals.map((terminal) => terminal.id)).toEqual(['planner'])
    expect(cleaned.paneGroups?.map((group) => group.id)).toEqual(['g2'])
    const plain = { ...project, terminals: [project.terminals[0]], paneGroups: [] }
    expect(withoutOrchestration(plain)).toBe(plain)
  })

  it('hands off the full conversation by default and narrows an unknown scope', () => {
    expect(normalizePreferences(undefined).handoffScope).toBe('full')
    expect(normalizePreferences({}).handoffScope).toBe('full')
    expect(normalizePreferences({ ...DEFAULT_PREFERENCES }).handoffScope).toBe('full')
    expect(
      normalizePreferences({ ...DEFAULT_PREFERENCES, handoffScope: 'user-only' }).handoffScope,
    ).toBe('user-only')
    expect(
      normalizePreferences({ ...DEFAULT_PREFERENCES, handoffScope: 'everything' as 'full' })
        .handoffScope,
    ).toBe('user-only')
  })

  it('keeps Discord Rich Presence opt-in while preserving an existing choice', () => {
    expect(normalizePreferences(undefined).discordRichPresenceEnabled).toBe(false)
    expect(
      normalizePreferences({
        ...DEFAULT_PREFERENCES,
        discordRichPresenceEnabled: true,
      }).discordRichPresenceEnabled,
    ).toBe(true)
    expect(
      normalizePreferences({
        ...DEFAULT_PREFERENCES,
        discordRichPresenceEnabled: false,
      }).discordRichPresenceEnabled,
    ).toBe(false)
  })

  it('defaults motion to animated and preserves a reduced-motion choice', () => {
    expect(normalizePreferences(undefined).motionPreference).toBe('animated')
    expect(
      normalizePreferences({
        ...DEFAULT_PREFERENCES,
        motionPreference: 'reduced',
      }).motionPreference,
    ).toBe('reduced')
    expect(
      normalizePreferences({
        ...DEFAULT_PREFERENCES,
        motionPreference: 'unsupported' as 'reduced',
      }).motionPreference,
    ).toBe('animated')
  })

  it('clamps Pomodoro durations to a sane range and falls back on invalid input', () => {
    expect(
      normalizePreferences({
        ...DEFAULT_PREFERENCES,
        pomodoroWorkMinutes: 0,
        pomodoroShortBreakMinutes: 999,
        pomodoroLongBreakMinutes: Number.NaN,
      }),
    ).toMatchObject({
      pomodoroWorkMinutes: 1,
      pomodoroShortBreakMinutes: 120,
      pomodoroLongBreakMinutes: DEFAULT_PREFERENCES.pomodoroLongBreakMinutes,
    })
  })

  it('discards a running Pomodoro session that already ended', () => {
    const preferences = normalizePreferences({
      ...DEFAULT_PREFERENCES,
      pomodoroSession: {
        phase: 'work',
        status: 'running',
        endsAt: Date.now() - 60_000,
        remainingMsAtPause: null,
        cyclesCompleted: 1,
        focusTodoId: null,
      },
    })

    expect(preferences.pomodoroSession).toMatchObject({ status: 'finished', endsAt: null })
  })
})

describe('todos normalization', () => {
  it('backfills PR fields when present and drops them when absent', () => {
    const todos = normalizeTodos([
      {
        id: 'a',
        title: 'Review PR',
        completed: false,
        prUrl: 'https://x',
        prNumber: 12,
        prRepo: 'o/r',
      },
      { id: 'b', title: 'Plain task', completed: false },
    ])

    expect(todos.find((t) => t.id === 'a')).toMatchObject({
      prUrl: 'https://x',
      prNumber: 12,
      prRepo: 'o/r',
    })
    expect(todos.find((t) => t.id === 'b')).not.toHaveProperty('prUrl')
  })

  it('drops a legacy Spotify Client Secret while retaining the non-secret Client ID', () => {
    const sentinel = 'legacy-client-secret-sentinel'
    const preferences = normalizePreferences({
      ...DEFAULT_PREFERENCES,
      spotifyClientId: 'public-client-id',
      spotifyClientSecret: sentinel,
    })

    expect(preferences.spotifyClientId).toBe('public-client-id')
    expect(preferences.spotifyClientSecret).toBe('')
    expect(JSON.stringify(preferences)).not.toContain(sentinel)
  })
})

describe('projects file migration', () => {
  it('adds isolated layout histories when migrating v6 data', () => {
    const migrated = migrate({
      ...EMPTY_PROJECTS_FILE,
      version: 6,
      projects: [{ id: 'project', gridLayoutHistory: undefined }],
      groups: [{ id: 'group', gridLayoutHistory: undefined }],
      preferences: { ...DEFAULT_PREFERENCES, workspaceGridLayoutHistory: undefined },
    })

    expect(migrated.version).toBe(9)
    expect(migrated.projects[0].gridLayoutHistory).toEqual([])
    expect(migrated.groups[0].gridLayoutHistory).toEqual([])
    expect(migrated.preferences.workspaceGridLayoutHistory).toEqual([])
  })

  it('carries forward remote sharing when migrating v7 data to v8', () => {
    const migrated = migrate({
      ...EMPTY_PROJECTS_FILE,
      version: 7,
      projects: [
        {
          id: 'project',
          terminals: [
            { id: 'excluded', remoteExcluded: true },
            { id: 'shared', remoteExcluded: false },
            { id: 'untouched' },
          ],
        },
      ],
    })

    expect(migrated.version).toBe(9)
    const terminals = migrated.projects[0].terminals
    expect(terminals.find((t) => t.id === 'excluded')?.remoteShared).toBe(false)
    expect(terminals.find((t) => t.id === 'shared')?.remoteShared).toBe(true)
    expect(terminals.find((t) => t.id === 'untouched')?.remoteShared).toBe(true)
  })

  it('leaves an explicit remoteShared value untouched when migrating to v8', () => {
    const migrated = migrate({
      ...EMPTY_PROJECTS_FILE,
      version: 7,
      projects: [
        {
          id: 'project',
          terminals: [{ id: 'terminal', remoteExcluded: true, remoteShared: true }],
        },
      ],
    })

    expect(migrated.projects[0].terminals[0].remoteShared).toBe(true)
  })

  it('starts a profile with no saved file with every usage provider off', () => {
    const off = { claude: false, codex: false, antigravity: false, kimi: false }
    expect(EMPTY_PROJECTS_FILE.preferences.usageAccess).toEqual(off)
    expect(normalizePreferences(undefined).usageAccess).toEqual(off)
  })

  it('keeps every usage provider on for a file saved before the usage consent existed', () => {
    const { usageAccess: _usageAccess, ...savedBeforeConsent } = DEFAULT_PREFERENCES
    const on = { claude: true, codex: true, antigravity: true, kimi: true }

    for (const version of [6, 8, 9]) {
      const migrated = migrate({ ...EMPTY_PROJECTS_FILE, version, preferences: savedBeforeConsent })
      expect(migrated.preferences.usageAccess).toEqual(on)
    }
    const withoutPreferences = migrate({ ...EMPTY_PROJECTS_FILE, preferences: undefined })
    expect(withoutPreferences.preferences.usageAccess).toEqual(on)
  })

  it('keeps a saved usage choice, and leaves a provider it does not name off', () => {
    const saved = (usageAccess: unknown) =>
      migrate({
        ...EMPTY_PROJECTS_FILE,
        preferences: { ...DEFAULT_PREFERENCES, usageAccess },
      }).preferences.usageAccess

    expect(saved({ claude: false, codex: false, antigravity: false })).toEqual({
      claude: false,
      codex: false,
      antigravity: false,
      kimi: false,
    })
    expect(saved({ claude: true, codex: false, antigravity: true })).toEqual({
      claude: true,
      codex: false,
      antigravity: true,
      kimi: false,
    })
    expect(saved({ codex: true })).toEqual({
      claude: false,
      codex: true,
      antigravity: false,
      kimi: false,
    })
  })

  it('does not turn usage back on when a migrated file is loaded again', () => {
    const { usageAccess: _usageAccess, ...savedBeforeConsent } = DEFAULT_PREFERENCES
    const first = migrate({ ...EMPTY_PROJECTS_FILE, version: 8, preferences: savedBeforeConsent })
    const turnedOff = {
      ...first,
      preferences: {
        ...first.preferences,
        usageAccess: { ...first.preferences.usageAccess, codex: false },
      },
    }

    const reloaded = migrate(JSON.parse(JSON.stringify(turnedOff)))
    expect(reloaded.preferences.usageAccess).toEqual({
      claude: true,
      codex: false,
      antigravity: true,
      kimi: true,
    })
  })
})

describe('Athena black-and-white theme', () => {
  it('moves the inherited purple default over once', () => {
    const migrated = normalizePreferences({ uiTheme: 'elite-indigo', appIconTheme: 'elite-indigo' })
    expect(migrated.uiTheme).toBe('elite-pure-black')
    expect(migrated.appIconTheme).toBe('elite-pure-black')
    expect(migrated.athenaMonochromeApplied).toBe(true)
  })

  it('keeps a theme chosen after the move, purple included', () => {
    const kept = normalizePreferences({
      uiTheme: 'elite-indigo',
      appIconTheme: 'elite-indigo',
      athenaMonochromeApplied: true,
    })
    expect(kept.uiTheme).toBe('elite-indigo')
    expect(normalizePreferences({ uiTheme: 'nord' }).uiTheme).toBe('nord')
  })
})
