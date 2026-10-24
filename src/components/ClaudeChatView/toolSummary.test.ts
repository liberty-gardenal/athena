import { describe, expect, it } from 'vitest'

import {
  diffReplacement,
  diffStats,
  displayPath,
  formatTokens,
  summarizeTool,
  toolDiff,
} from './toolSummary'

describe('displayPath', () => {
  it('shows paths inside the working folder relative to it', () => {
    expect(displayPath('/repo/src/a.ts', '/repo')).toBe('src/a.ts')
    expect(displayPath('C:\\repo\\src\\a.ts', 'C:\\repo\\')).toBe('src/a.ts')
    expect(displayPath('/other/a.ts', '/repo')).toBe('/other/a.ts')
    expect(displayPath('/repository/a.ts', '/repo')).toBe('/repository/a.ts')
  })
})

describe('summarizeTool', () => {
  it('describes common tools by what they touch', () => {
    expect(summarizeTool('Bash', { command: 'npm test\nnpm run build' }, '/r')).toEqual({
      label: 'Bash',
      target: 'npm test',
      mono: true,
    })
    expect(summarizeTool('Read', { file_path: '/r/a.ts', offset: 10, limit: 5 }, '/r').target).toBe(
      'a.ts :10-15',
    )
    expect(summarizeTool('Grep', { pattern: 'TODO', path: '/r/src' }, '/r').target).toBe(
      'TODO · src',
    )
    expect(
      summarizeTool('Task', { description: 'Find usages', subagent_type: 'Explore' }, '/r'),
    ).toMatchObject({
      label: 'Task · Explore',
      target: 'Find usages',
    })
  })

  it('splits MCP tool names into server and tool', () => {
    expect(summarizeTool('mcp__github__create_issue', { title: 'Bug' }, '/r')).toEqual({
      label: 'github · create_issue',
      target: 'Bug',
      mono: false,
    })
  })
})

describe('diffs', () => {
  it('keeps shared lines as context around the change', () => {
    expect(diffReplacement('a\nb\nc', 'a\nB\nc')).toEqual([
      { kind: 'context', text: 'a' },
      { kind: 'remove', text: 'b' },
      { kind: 'add', text: 'B' },
      { kind: 'context', text: 'c' },
    ])
  })

  it('covers Edit, MultiEdit and Write calls', () => {
    expect(diffStats(toolDiff('Edit', { old_string: 'x', new_string: 'y\nz' }) ?? [])).toEqual({
      added: 2,
      removed: 1,
    })
    const multi = toolDiff('MultiEdit', {
      edits: [
        { old_string: 'a', new_string: 'b' },
        { old_string: 'c', new_string: 'd' },
      ],
    })
    expect(diffStats(multi ?? [])).toEqual({ added: 2, removed: 2 })
    expect(toolDiff('Write', { content: 'one\ntwo\n' })).toEqual([
      { kind: 'add', text: 'one' },
      { kind: 'add', text: 'two' },
    ])
    expect(toolDiff('Bash', { command: 'ls' })).toBeNull()
  })
})

describe('formatTokens', () => {
  it('abbreviates large counts', () => {
    expect(formatTokens(950)).toBe('950')
    expect(formatTokens(12_400)).toBe('12k')
    expect(formatTokens(1_500)).toBe('1.5k')
    expect(formatTokens(1_200_000)).toBe('1.2M')
  })
})
