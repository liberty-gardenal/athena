import { createContext } from 'react'

/** What the inline media of a chat needs from its view. */
export type ChatMedia = {
  /** Folder relative paths in the conversation resolve against. */
  cwd: string
  /** Puts text into the composer, such as a timestamped note on a video. */
  comment: (text: string) => void
}

export const ChatMediaContext = createContext<ChatMedia>({ cwd: '', comment: () => {} })
