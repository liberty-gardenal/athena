import { beforeEach, describe, expect, it, vi } from 'vitest'

const { invoke } = vi.hoisted(() => ({
  invoke: vi.fn(() => Promise.resolve({ id: 'x' })),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

import { restartPty } from './pty'

describe('restartPty', () => {
  beforeEach(() => invoke.mockClear())

  it('restarts a PTY', async () => {
    await restartPty({ id: 'abc', cols: 80, rows: 24 } as Parameters<typeof restartPty>[0])
    expect(invoke).toHaveBeenCalledWith('restart_pty', expect.objectContaining({ id: 'abc' }))
  })
})
