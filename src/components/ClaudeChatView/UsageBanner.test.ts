import { describe, expect, it } from 'vitest'

import type { ClaudeUsage } from '../../lib/tauri'
import { limitWarning, resetIn } from './UsageBanner'

function usage(session: number, weekly: number): ClaudeUsage {
  const window = (utilization: number) => ({ utilization, resets_at: '2026-10-25T00:00:00Z' })
  return { five_hour: window(session), seven_day: window(weekly), seven_day_opus: window(0) }
}

describe('limitWarning', () => {
  it('stays hidden below the warning level', () => {
    expect(limitWarning(usage(40, 70))).toBeNull()
    expect(limitWarning(null)).toBeNull()
  })

  it('names the fuller window', () => {
    expect(limitWarning(usage(43, 81))?.window).toBe('weekly')
    expect(limitWarning(usage(92, 60))?.window).toBe('session')
  })
})

describe('resetIn', () => {
  const now = Date.parse('2026-10-24T14:00:00Z')
  it('reads like the extension', () => {
    expect(resetIn('2026-10-24T14:45:00Z', now)).toBe('45m')
    expect(resetIn('2026-10-25T00:30:00Z', now)).toBe('10h')
    expect(resetIn('2026-10-27T18:00:00Z', now)).toBe('3d 4h')
    expect(resetIn('2026-10-24T13:00:00Z', now)).toBe('0m')
  })
})
