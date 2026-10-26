import { describe, expect, it } from 'vitest'

import { LINK_PREFIX, linkifyWikilinks, resolveTarget, splitFrontmatter } from './noteText'

describe('note text', () => {
  it('takes the frontmatter off the top', () => {
    expect(splitFrontmatter('---\ntipo: sessao\n---\n# Título\n')).toEqual({
      frontmatter: 'tipo: sessao',
      body: '# Título\n',
    })
    expect(splitFrontmatter('# Sem propriedades')).toEqual({
      frontmatter: '',
      body: '# Sem propriedades',
    })
  })

  it('turns wikilinks, aliases and headings into links the reader follows', () => {
    expect(linkifyWikilinks('ver [[beacon-context/CLAUDE|Beacon]] e [[Decisão#Contexto]]')).toBe(
      `ver [Beacon](${LINK_PREFIX}beacon-context%2FCLAUDE) e [Decisão](${LINK_PREFIX}Decis%C3%A3o)`,
    )
    expect(linkifyWikilinks('![[imagem.png]]')).toBe(`[imagem.png](${LINK_PREFIX}imagem.png)`)
  })

  it('finds the note a link names, by file name first', () => {
    const paths = ['a/Cérebro.md', 'beacon-context/CLAUDE.md', 'hermes-context/CLAUDE.md']
    expect(resolveTarget('cérebro', paths)).toBe('a/Cérebro.md')
    expect(resolveTarget('beacon-context/CLAUDE', paths)).toBe('beacon-context/CLAUDE.md')
    expect(resolveTarget('nada', paths)).toBeNull()
  })
})
