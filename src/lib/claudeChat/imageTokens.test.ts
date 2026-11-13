import { describe, expect, it } from 'vitest'

import {
  insertAt,
  messageContent,
  removeToken,
  splitImageTokens,
  tokenAtCaret,
} from './imageTokens'
import type { ChatImage } from './protocol'

const a: ChatImage = { mediaType: 'image/png', data: 'AAA', label: 'Image 1' }
const b: ChatImage = { mediaType: 'image/png', data: 'BBB', label: 'Image 2' }
const loose: ChatImage = { mediaType: 'image/png', data: 'CCC' }

describe('image tokens', () => {
  it('sends each image right after the text that names it', () => {
    const content = messageContent('the header [Image 1] and the footer [Image 2] please', [a, b])
    expect(content).toEqual([
      { type: 'text', text: 'the header [Image 1]' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
      { type: 'text', text: ' and the footer [Image 2]' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBB' } },
      { type: 'text', text: ' please' },
    ])
  })

  it('keeps images the text does not name first, as before', () => {
    expect(messageContent('look', [loose])).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'CCC' } },
      { type: 'text', text: 'look' },
    ])
    expect(messageContent('see [Image 1]', [a, loose]).map((block) => block.type)).toEqual([
      'image',
      'text',
      'image',
    ])
  })

  it('splits the text for the chips', () => {
    expect(splitImageTokens('x [Image 2] y', [a, b])).toEqual([
      { kind: 'text', text: 'x ' },
      { kind: 'token', image: b },
      { kind: 'text', text: ' y' },
    ])
    expect(splitImageTokens('plain', [loose])).toEqual([{ kind: 'text', text: 'plain' }])
  })

  it('inserts at the caret with spaces only where needed', () => {
    expect(insertAt('', 0, '[Image 1]')).toEqual({ text: '[Image 1] ', caret: 10 })
    expect(insertAt('fix this', 3, '[Image 1]')).toEqual({ text: 'fix [Image 1] this', caret: 13 })
    expect(insertAt('fix ', 4, '[Image 1]')).toEqual({ text: 'fix [Image 1] ', caret: 14 })
  })

  it('removes a token as one piece', () => {
    expect(removeToken('a [Image 1] b', 'Image 1')).toBe('a b')
    expect(removeToken('a [Image 1]', 'Image 1')).toBe('a')
    expect(tokenAtCaret('a [Image 1]', 11, [a], 'before')).toBe(a)
    expect(tokenAtCaret('a [Image 1]', 2, [a], 'after')).toBe(a)
    expect(tokenAtCaret('a [Image 1]', 5, [a], 'before')).toBeNull()
  })
})
