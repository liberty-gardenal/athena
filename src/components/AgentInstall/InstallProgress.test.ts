import { describe, expect, it } from 'vitest'

import { installElapsed } from './InstallProgress'

describe('installElapsed', () => {
  it('counts minutes and seconds since the start', () => {
    expect(installElapsed(1_000, 1_000)).toBe('0:00')
    expect(installElapsed(0, 65_400)).toBe('1:05')
  })

  it('never goes negative when the clocks disagree', () => {
    expect(installElapsed(5_000, 1_000)).toBe('0:00')
  })
})
