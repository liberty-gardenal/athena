import { describe, expect, it } from 'vitest'

import { createAcpDriver } from './acp'
import { createChatState, reduceChatEvent, toolResultImages } from './protocol'

const PNG = 'iVBORw0KGgo='

describe('tool result images', () => {
  it('reads the Messages API and the raw MCP image shapes', () => {
    expect(
      toolResultImages([
        { type: 'text', text: 'captured' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
        { type: 'image', data: PNG, mimeType: 'image/jpeg' },
        { type: 'image', source: { type: 'url', url: 'https://x' } },
      ]),
    ).toEqual([
      { mediaType: 'image/png', data: PNG },
      { mediaType: 'image/jpeg', data: PNG },
    ])
    expect(toolResultImages('plain text')).toEqual([])
  })

  it('keeps a screenshot on the tool result and still shows its text', () => {
    const state = reduceChatEvent(createChatState(), {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
            ],
          },
          { type: 'tool_result', tool_use_id: 'toolu_2', content: 'no image here' },
        ],
      },
      parent_tool_use_id: null,
    })
    expect(state.toolResults.toolu_1).toEqual({
      content: '[image]',
      isError: false,
      images: [{ mediaType: 'image/png', data: PNG }],
    })
    expect(state.toolResults.toolu_2).toEqual({ content: 'no image here', isError: false })
  })

  it('carries an ACP agent screenshot into its tool card', () => {
    const driver = createAcpDriver({
      cwd: '/code',
      write: () => undefined,
      onFatal: () => undefined,
    })
    let state = { ...createChatState(), busy: true }
    const feed = (raw: unknown) => {
      for (const event of driver.receive(raw)) state = reduceChatEvent(state, event)
    }
    const update = (u: Record<string, unknown>) => ({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: u },
    })
    feed({ jsonrpc: '2.0', id: 1, result: {} })
    feed({ jsonrpc: '2.0', id: 2, result: { sessionId: 's1' } })
    driver.prompt([{ type: 'text', text: 'capture the screen' }])
    feed(
      update({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'screen', status: 'pending' }),
    )
    feed(
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        status: 'completed',
        content: [
          { type: 'content', content: { type: 'text', text: 'saved shot.png' } },
          { type: 'content', content: { type: 'image', data: PNG, mimeType: 'image/png' } },
        ],
      }),
    )
    expect(state.toolResults['acp-tool-c1']).toMatchObject({
      content: 'saved shot.png\n[image]',
      images: [{ mediaType: 'image/png', data: PNG }],
    })
  })
})
