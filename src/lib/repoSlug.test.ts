import { describe, expect, it } from 'vitest'

import { repoSlug } from './repoSlug'

describe('repoSlug', () => {
  it('turns a project name into a GitHub repository name', () => {
    expect(repoSlug('Website Xandy')).toBe('website-xandy')
    expect(repoSlug('Delícias do Xandy!')).toBe('delicias-do-xandy')
    expect(repoSlug('  my_app.v2  ')).toBe('my_app.v2')
    expect(repoSlug('***')).toBe('')
    expect(repoSlug('x'.repeat(150))).toHaveLength(100)
  })
})
