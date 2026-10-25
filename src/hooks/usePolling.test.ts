import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installWindowActivity, resetWindowActivityForTests } from '../lib/windowActivity'
import { usePolling } from './usePolling'

beforeEach(() => {
  vi.useFakeTimers()
  resetWindowActivityForTests()
  installWindowActivity()
})

afterEach(() => {
  vi.useRealTimers()
  resetWindowActivityForTests()
})

describe('usePolling', () => {
  it('ticks on an interval only while the window is active, and once on return', () => {
    const tick = vi.fn()
    renderHook(() => usePolling(tick, 1000))
    expect(tick).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(2000)
    expect(tick).toHaveBeenCalledTimes(3)

    window.dispatchEvent(new Event('blur'))
    vi.advanceTimersByTime(5000)
    expect(tick).toHaveBeenCalledTimes(3)
    expect(document.documentElement.dataset.windowInactive).toBe('')

    window.dispatchEvent(new Event('focus'))
    expect(tick).toHaveBeenCalledTimes(4)
    expect(document.documentElement.dataset.windowInactive).toBeUndefined()
    vi.advanceTimersByTime(1000)
    expect(tick).toHaveBeenCalledTimes(5)
  })

  it('schedules nothing while disabled', () => {
    const tick = vi.fn()
    renderHook(() => usePolling(tick, 1000, false))
    vi.advanceTimersByTime(3000)
    expect(tick).not.toHaveBeenCalled()
  })
})
