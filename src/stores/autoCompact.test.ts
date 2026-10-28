import { describe, expect, it } from 'vitest'

import { createChatState, reduceChatEvent } from '../lib/claudeChat/protocol'
import {
  AUTO_COMPACT_AT,
  AUTO_COMPACT_TOKENS,
  autoCompactShare,
  rearmAfterCompaction,
} from './claudeChatStore'

describe('automatic compaction threshold', () => {
  it('is 80% of a small window and 200k tokens of a large one', () => {
    expect(autoCompactShare({ contextWindow: 200_000 })).toBe(AUTO_COMPACT_AT)
    expect(autoCompactShare({ contextWindow: 1_000_000 })).toBeCloseTo(
      AUTO_COMPACT_TOKENS / 1_000_000,
    )
    expect(autoCompactShare({ contextWindow: 0 })).toBe(AUTO_COMPACT_AT)
  })

  it('comes back after the chat grows 50k tokens past where a compaction left it', () => {
    const window = 1_000_000
    // The summary left the chat at 238k, above the 200k threshold.
    let state = rearmAfterCompaction(0.3, undefined, window)
    state = rearmAfterCompaction(0.238, state.floor, window)
    expect(state).toEqual({ armed: false, floor: 0.238 })
    expect(rearmAfterCompaction(0.27, state.floor, window).armed).toBe(false)
    expect(rearmAfterCompaction(0.29, state.floor, window).armed).toBe(true)
  })

  it('counts a turn the CLI started by itself as busy, so it can end in a compaction', () => {
    const lead = reduceChatEvent(createChatState(), {
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 10 } } },
    })
    expect(lead.busy).toBe(true)
    const subagent = reduceChatEvent(createChatState(), {
      type: 'stream_event',
      parent_tool_use_id: 'toolu_bg',
      event: { type: 'message_start', message: { id: 'm2' } },
    })
    expect(subagent.busy).toBe(false)
  })
})
