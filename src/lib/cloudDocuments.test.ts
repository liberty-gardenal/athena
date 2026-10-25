import { describe, expect, it } from 'vitest'

import {
  type CloudProjectEntry,
  type CloudSessionEntry,
  mergeProjects,
  mergeSessions,
  normalizeRepoUrl,
  projectKey,
  projectsElsewhere,
  readProjects,
  sessionsElsewhere,
  summarizePrompt,
} from './cloudDocuments'

function project(overrides: Partial<CloudProjectEntry>): CloudProjectEntry {
  return {
    key: 'github.com/me/app',
    name: 'app',
    repoUrl: 'https://github.com/me/app.git',
    folderName: 'app',
    device: 'mac',
    deviceLabel: 'macOS',
    updatedAt: 1,
    ...overrides,
  }
}

function session(overrides: Partial<CloudSessionEntry>): CloudSessionEntry {
  return {
    id: 's1',
    agent: 'claude',
    projectKey: 'github.com/me/app',
    projectName: 'app',
    title: 'Fix login',
    summary: 'fix the login test',
    messageCount: 4,
    modifiedAt: 10,
    device: 'mac',
    deviceLabel: 'macOS',
    ...overrides,
  }
}

describe('normalizeRepoUrl', () => {
  it('treats ssh, https and .git variants of one repo as the same key', () => {
    const forms = [
      'git@github.com:Me/App.git',
      'https://github.com/me/app',
      'https://github.com/me/app.git/',
      'ssh://git@github.com/me/app.git',
    ]
    expect(new Set(forms.map(normalizeRepoUrl))).toEqual(new Set(['github.com/me/app']))
    expect(normalizeRepoUrl('')).toBeNull()
    expect(projectKey(null, 'mac', 'p1')).toBe('local:mac:p1')
  })
})

describe('summarizePrompt', () => {
  it('flattens, shortens and masks credentials', () => {
    // Built from parts so the fake credentials never sit in the source as a literal key.
    const anthropic = ['sk', 'ant', 'REDACTEDREDACTEDREDACTED'].join('-')
    const github = ['ghp', '0123456789abcdefghijABCDEFGHIJ'].join('_')
    const text = summarizePrompt(`use key ${anthropic} and\n token=abc123 plus ${github}`)
    expect(text).not.toMatch(/sk-ant|ghp_0123|abc123/)
    expect(text).toContain('token=•••')
    expect(summarizePrompt('x'.repeat(500)).length).toBeLessThanOrEqual(200)
    expect(summarizePrompt(null)).toBe('')
    expect(
      summarizePrompt('edit /Users/me/Documents/GitHub/Athenas/athena/src/lib/cloudDocuments.ts'),
    ).toContain('/Users/me/Documents')
  })
})

describe('merging documents', () => {
  it('replaces this device projects and keeps the others', () => {
    const remote = [
      project({ device: 'mac', name: 'old' }),
      project({ device: 'pc', name: 'pc copy' }),
    ]
    const merged = mergeProjects(remote, [project({ device: 'mac', name: 'new' })], 'mac')
    expect(merged.projects.map((p) => `${p.device}:${p.name}`)).toEqual(['pc:pc copy', 'mac:new'])
  })

  it('keeps the newest copy of each session and caps the list', () => {
    const merged = mergeSessions(
      [session({ id: 'a', modifiedAt: 5, title: 'old' }), session({ id: 'b', modifiedAt: 1 })],
      [session({ id: 'a', modifiedAt: 9, title: 'new' })],
    )
    expect(merged.sessions.map((s) => `${s.id}:${s.title}`)).toEqual(['a:new', 'b:Fix login'])
  })

  it('lists what only other devices have', () => {
    const local = [project({ key: 'github.com/me/app' })]
    const remote = [
      project({ key: 'github.com/me/app', device: 'pc' }),
      project({ key: 'github.com/me/api', name: 'api', device: 'pc' }),
      project({ key: 'github.com/me/api', name: 'api', device: 'laptop' }),
    ]
    expect(projectsElsewhere(remote, local, 'mac').map((p) => p.key)).toEqual(['github.com/me/api'])
    expect(
      sessionsElsewhere(
        [session({ device: 'mac' }), session({ id: 'x', device: 'pc' })],
        'mac',
      ).map((s) => s.id),
    ).toEqual(['x'])
  })

  it('ignores malformed payloads', () => {
    expect(readProjects(null)).toEqual([])
    expect(readProjects({ projects: [{ key: 1 }, project({})] })).toHaveLength(1)
  })
})
