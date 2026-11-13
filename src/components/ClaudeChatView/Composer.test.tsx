import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatImage } from '../../lib/claudeChat/protocol'
import { Composer } from './Composer'

afterEach(cleanup)

function setup() {
  const onSend = vi.fn<(text: string, images: ChatImage[]) => void>()
  render(
    <Composer
      busy={false}
      models={[]}
      model="default"
      mode="default"
      modes={['default']}
      effort={null}
      commands={[]}
      contextUsage={0}
      autoCompactAt={0.8}
      focusToken={0}
      cwd=""
      paletteSections={() => []}
      onSend={onSend}
      onStop={() => undefined}
      onModelChange={() => undefined}
      onModeChange={() => undefined}
      onEffortChange={() => undefined}
    />,
  )
  const area = screen.getByRole('textbox') as HTMLTextAreaElement
  return { onSend, area }
}

const pasteImage = (area: HTMLTextAreaElement) => {
  const file = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' })
  fireEvent.paste(area, { clipboardData: { files: [file], items: [], types: ['Files'] } })
}

describe('composer image tokens', () => {
  it('drops a token where the caret is and sends each image after its token', async () => {
    const { onSend, area } = setup()
    fireEvent.change(area, { target: { value: 'fix the header' } })
    area.focus()
    area.setSelectionRange(14, 14)
    pasteImage(area)
    await waitFor(() => expect(area.value).toBe('fix the header [Image 1] '))
    // The composer puts the caret after the token on the next frame; let it land first.
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    fireEvent.change(area, { target: { value: 'fix the header [Image 1] and the footer ' } })
    area.setSelectionRange(area.value.length, area.value.length)
    pasteImage(area)
    await waitFor(() =>
      expect(area.value).toBe('fix the header [Image 1] and the footer [Image 2] '),
    )
    expect(screen.getByText('Image 1')).toBeTruthy()
    fireEvent.keyDown(area, { key: 'Enter' })
    const [text, images] = onSend.mock.calls[0]
    expect(text).toBe('fix the header [Image 1] and the footer [Image 2] ')
    expect(images.map((image) => image.label)).toEqual(['Image 1', 'Image 2'])
  })

  it('removes the token with the image, and Backspace takes the token as one piece', async () => {
    const { area } = setup()
    area.focus()
    pasteImage(area)
    pasteImage(area)
    await waitFor(() => expect(area.value).toBe('[Image 1] [Image 2] '))
    fireEvent.click(screen.getAllByRole('button', { name: /remove/i })[0])
    await waitFor(() => expect(area.value).toBe('[Image 2] '))
    area.setSelectionRange(9, 9)
    fireEvent.keyDown(area, { key: 'Backspace' })
    await waitFor(() => expect(area.value).toBe(' '))
    expect(screen.queryByText('Image 2')).toBeNull()
  })
})
