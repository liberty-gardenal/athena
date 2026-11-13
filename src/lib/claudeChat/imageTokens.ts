/**
 * Images referenced in the text of a message. A pasted or attached image drops a token such as
 * `[Image 1]` where the caret was, and the message carries each image right after its token, so a
 * prompt about several things says which picture belongs to which part.
 */

import type { ChatImage } from './protocol'

type Json = Record<string, unknown>

export const imageToken = (label: string): string => `[${label}]`

export type TokenPiece = { kind: 'text'; text: string } | { kind: 'token'; image: ChatImage }

/** The text cut at the tokens of these images, in order. */
export function splitImageTokens(text: string, images: readonly ChatImage[]): TokenPiece[] {
  const labelled = images.filter((image) => image.label)
  if (!labelled.length || !text) return text ? [{ kind: 'text', text }] : []
  const pieces: TokenPiece[] = []
  let rest = text
  while (rest) {
    let first: { at: number; image: ChatImage } | null = null
    for (const image of labelled) {
      const at = rest.indexOf(imageToken(image.label as string))
      if (at >= 0 && (first === null || at < first.at)) first = { at, image }
    }
    if (!first) {
      pieces.push({ kind: 'text', text: rest })
      break
    }
    if (first.at > 0) pieces.push({ kind: 'text', text: rest.slice(0, first.at) })
    pieces.push({ kind: 'token', image: first.image })
    rest = rest.slice(first.at + imageToken(first.image.label as string).length)
  }
  return pieces
}

const imageBlock = (image: ChatImage): Json => ({
  type: 'image',
  source: { type: 'base64', media_type: image.mediaType, data: image.data },
})

/**
 * Claude content blocks for a message: each image right after its token (the token stays in the
 * text, so the model reads which one it is), and images the text never names first, as before.
 */
export function messageContent(text: string, images: readonly ChatImage[]): Json[] {
  const pieces = splitImageTokens(text, images)
  const placed = new Set(pieces.flatMap((piece) => (piece.kind === 'token' ? [piece.image] : [])))
  const content: Json[] = images.filter((image) => !placed.has(image)).map(imageBlock)
  if (!placed.size) {
    if (text.trim()) content.push({ type: 'text', text })
    return content
  }
  let pending = ''
  for (const piece of pieces) {
    if (piece.kind === 'text') {
      pending += piece.text
      continue
    }
    pending += imageToken(piece.image.label as string)
    content.push({ type: 'text', text: pending })
    content.push(imageBlock(piece.image))
    pending = ''
  }
  if (pending.trim()) content.push({ type: 'text', text: pending })
  return content
}

/** Inserts `value` at `caret`, with a space on each side where the text needs one. */
export function insertAt(
  text: string,
  caret: number,
  value: string,
): { text: string; caret: number } {
  const at = Math.max(0, Math.min(caret, text.length))
  const before = text.slice(0, at)
  const after = text.slice(at)
  const lead = before && !/\s$/.test(before) ? ' ' : ''
  const trail = after && !/^\s/.test(after) ? ' ' : after ? '' : ' '
  const next = `${before}${lead}${value}${trail}${after}`
  return { text: next, caret: before.length + lead.length + value.length + trail.length }
}

/** Removes an image's token and one space next to it. */
export function removeToken(text: string, label: string): string {
  const token = imageToken(label)
  const at = text.indexOf(token)
  if (at < 0) return text
  let end = at + token.length
  if (text[end] === ' ') end += 1
  else if (at > 0 && text[at - 1] === ' ') return text.slice(0, at - 1) + text.slice(end)
  return text.slice(0, at) + text.slice(end)
}

/** The image whose token ends at the caret (Backspace) or starts at it (Delete). */
export function tokenAtCaret(
  text: string,
  caret: number,
  images: readonly ChatImage[],
  direction: 'before' | 'after',
): ChatImage | null {
  for (const image of images) {
    if (!image.label) continue
    const token = imageToken(image.label)
    if (direction === 'before' && text.slice(0, caret).endsWith(token)) return image
    if (direction === 'after' && text.slice(caret).startsWith(token)) return image
  }
  return null
}
