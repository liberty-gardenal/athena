import { describe, expect, it } from 'vitest'

import {
  attachmentsText,
  formatTimestamp,
  isImagePath,
  isVideoPath,
  videoPathsIn,
} from './chatMedia'

describe('chat media', () => {
  it('finds the videos an agent delivered, absolute or relative to the chat folder', () => {
    const text = [
      'Rendered `output/final-clips/01-hook/clip-vertical.mp4` and the master at',
      '/Users/me/Clipper/runs/ep12/05-FINAL.MOV, plus [the preview](./preview/02.webm).',
      'Again: output/final-clips/01-hook/clip-vertical.mp4 · https://cdn.example.com/a.mp4',
      '~/Movies/skip.mp4 and notes.mp4.txt stay text.',
    ].join('\n')
    expect(videoPathsIn(text, '/Users/me/Clipper')).toEqual([
      '/Users/me/Clipper/output/final-clips/01-hook/clip-vertical.mp4',
      '/Users/me/Clipper/runs/ep12/05-FINAL.MOV',
      '/Users/me/Clipper/preview/02.webm',
    ])
  })

  it('reads Windows paths and caps a long listing', () => {
    expect(videoPathsIn('saved C:\\clips\\a.mp4', 'C:\\clips')).toEqual(['C:\\clips\\a.mp4'])
    const many = Array.from({ length: 10 }, (_, i) => `/v/${i}.mp4`).join(' ')
    expect(videoPathsIn(many, '/v')).toHaveLength(6)
  })

  it('tells videos from images', () => {
    expect(isVideoPath('/a/b.M4V')).toBe(true)
    expect(isVideoPath('/a/b.mkv')).toBe(false)
    expect(isImagePath('/a/shot.PNG')).toBe(true)
  })

  it('formats a video moment and hands attachments over by path', () => {
    expect(formatTimestamp(12.44)).toBe('0:12.4')
    expect(formatTimestamp(75)).toBe('1:15.0')
    expect(attachmentsText('cut the intro', ['/v/raw.mov'])).toBe(
      'cut the intro\n\nAttached files:\n- /v/raw.mov',
    )
    expect(attachmentsText('', ['/v/raw.mov'])).toBe('Attached files:\n- /v/raw.mov')
    expect(attachmentsText('hi', [])).toBe('hi')
  })
})
