import { describe, expect, it } from 'vitest'

import { insertMention, mentionQueryAt, rankFiles, slashQueryOf } from './mentions'

const FILES = [
  'README.md',
  'src/components/ClaudeChatView/Composer.tsx',
  'src/components/ClaudeChatView/ComposerMenu.css',
  'src/lib/claudeChat/protocol.ts',
  'docs/CHANGELOG.md',
  'src-tauri/src/filesystem.rs',
]

describe('mentions', () => {
  it('finds the @query right before the caret only', () => {
    expect(mentionQueryAt('look at @comp', 13)).toBe('comp')
    expect(mentionQueryAt('@', 1)).toBe('')
    expect(mentionQueryAt('mail me@x.com', 13)).toBeUndefined()
    expect(mentionQueryAt('@a.ts done', 10)).toBeUndefined()
    expect(slashQueryOf('/des')).toBe('des')
    expect(slashQueryOf('/compact now')).toBeUndefined()
  })

  it('ranks names that start with the query, then contain it, then fuzzy paths', () => {
    expect(rankFiles(FILES, 'comp')).toEqual(
      [
        'src/components/ClaudeChatView/Composer.tsx',
        'src/components/ClaudeChatView/ComposerMenu.css',
        'src/lib/claudeChat/protocol.ts',
        'docs/CHANGELOG.md',
        'src-tauri/src/filesystem.rs',
      ].slice(0, 2),
    )
    expect(rankFiles(FILES, 'log')[0]).toBe('docs/CHANGELOG.md')
    expect(rankFiles(FILES, 'fsrs')[0]).toBe('src-tauri/src/filesystem.rs')
    expect(rankFiles(FILES, '')[0]).toBe('README.md')
    expect(rankFiles(FILES, 'zzz')).toEqual([])
  })

  it('replaces the typed mention with the chosen path', () => {
    expect(insertMention('fix @comp please', 9, 'src/Composer.tsx')).toEqual({
      text: 'fix @src/Composer.tsx please',
      caret: 22,
    })
  })
})
