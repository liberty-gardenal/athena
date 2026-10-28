import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'

import type { ChatImage, ChatItem, ChatState } from '../../lib/claudeChat/protocol'
import { collectChatImages, OpenImageContext } from './chatImages'
import { ImageStrip, ImageViewer } from './ImageViewer'

const shot = (data: string): ChatImage => ({ mediaType: 'image/png', data })

function Harness({ images }: { images: ChatImage[] }) {
  const [index, setIndex] = useState<number | null>(null)
  return (
    <OpenImageContext.Provider value={(image) => setIndex(images.indexOf(image))}>
      <ImageStrip images={images} />
      {index !== null ? (
        <ImageViewer
          images={images}
          index={index}
          onIndexChange={setIndex}
          onClose={() => setIndex(null)}
        />
      ) : null}
    </OpenImageContext.Provider>
  )
}

describe('chat images', () => {
  it('collects attachments and tool images in reading order', () => {
    const a = shot('a')
    const b = shot('b')
    const c = shot('c')
    const items: ChatItem[] = [
      { kind: 'user', id: 'u1', text: 'look', images: [a] },
      {
        kind: 'assistant',
        id: 'm1',
        blocks: [
          { type: 'text', text: 'capturing' },
          { type: 'tool_use', id: 't1', name: 'Read', input: {} },
          { type: 'tool_use', id: 't2', name: 'Bash', input: {} },
        ],
        finalized: 3,
        streaming: false,
        parentToolUseId: null,
      },
    ]
    const results: ChatState['toolResults'] = {
      t1: { content: '[image]', isError: false, images: [b, c] },
      t2: { content: 'ok', isError: false },
    }
    expect(collectChatImages(items, results)).toEqual([a, b, c])
  })

  it('opens a thumbnail, pages with the arrows and closes with Esc', () => {
    render(<Harness images={[shot('a'), shot('b')]} />)
    const thumbs = screen.getAllByRole('button', { name: 'Open image' })
    expect(thumbs).toHaveLength(2)

    fireEvent.click(thumbs[0])
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText('1 of 2')).toBeTruthy()

    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(screen.getByText('2 of 2')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Next image' })).toBeNull()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
