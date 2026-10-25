import { describe, expect, it } from 'vitest'

import { runProjectDir } from './studioStore'

describe('runProjectDir', () => {
  it('is the project folder above runs/', () => {
    expect(runProjectDir('/p/Clipper/runs/20261015-ep')).toBe('/p/Clipper')
    expect(runProjectDir('/p/Clipper/runs/20261015-ep/')).toBe('/p/Clipper')
    expect(runProjectDir('/p/Clipper/outra/20261015-ep')).toBe('/p/Clipper/outra')
  })
})
