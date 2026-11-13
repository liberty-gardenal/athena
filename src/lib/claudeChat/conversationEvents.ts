/**
 * Shortcuts and the ⌘K palette ask a chat view to start a new conversation, show its past ones or
 * open its MCP servers.
 * The view owns the launch options, so the request travels as a window event it listens for.
 */

export type ChatConversationAction = 'new' | 'history' | 'mcp'

export const CHAT_CONVERSATION_EVENT = 'athena:chat-conversation'

export type ChatConversationDetail = { tabId: string; action: ChatConversationAction }

export function requestChatConversation(tabId: string, action: ChatConversationAction): void {
  window.dispatchEvent(
    new CustomEvent<ChatConversationDetail>(CHAT_CONVERSATION_EVENT, {
      detail: { tabId, action },
    }),
  )
}
