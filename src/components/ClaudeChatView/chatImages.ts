import { createContext } from 'react'

import type { ChatImage, ChatItem, ChatState } from '../../lib/claudeChat/protocol'

export function imageSrc(image: ChatImage): string {
  return `data:${image.mediaType || 'image/png'};base64,${image.data}`
}

/**
 * Every image of a conversation in reading order: what the person attached and what tools
 * returned (a Read of a PNG, a screenshot). The viewer pages through them, so a run of captures
 * reads as the work's progress.
 */
export function collectChatImages(
  items: ChatItem[],
  toolResults: ChatState['toolResults'],
): ChatImage[] {
  const images: ChatImage[] = []
  for (const item of items) {
    if (item.kind === 'user') images.push(...item.images)
    else if (item.kind === 'assistant') {
      for (const block of item.blocks) {
        if (block?.type === 'tool_use') images.push(...(toolResults[block.id]?.images ?? []))
      }
    }
  }
  return images
}

/** Opens an image in the conversation's viewer; a no-op outside a chat. */
export const OpenImageContext = createContext<(image: ChatImage) => void>(() => {})
