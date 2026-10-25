import { describe, expect, it } from 'vitest'

import { mediaUrl } from './media'

describe('mediaUrl', () => {
  it('encodes each path segment for the athena-media scheme', () => {
    expect(mediaUrl('/Users/me/Clipper/runs/a b/03-FINAL.mp4')).toBe(
      'athena-media://localhost/Users/me/Clipper/runs/a%20b/03-FINAL.mp4',
    )
    expect(mediaUrl('/v/sessões #1.mp4')).toBe('athena-media://localhost/v/sess%C3%B5es%20%231.mp4')
  })
})
