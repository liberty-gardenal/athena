import { describe, expect, it } from 'vitest'

import { AUTO_COMPACT_AT, AUTO_COMPACT_TOKENS, autoCompactShare } from './claudeChatStore'

describe('automatic compaction threshold', () => {
  it('is 80% of a small window and 200k tokens of a large one', () => {
    expect(autoCompactShare({ contextWindow: 200_000 })).toBe(AUTO_COMPACT_AT)
    expect(autoCompactShare({ contextWindow: 1_000_000 })).toBeCloseTo(
      AUTO_COMPACT_TOKENS / 1_000_000,
    )
    expect(autoCompactShare({ contextWindow: 0 })).toBe(AUTO_COMPACT_AT)
  })
})
