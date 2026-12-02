import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const install = vi.hoisted(() => ({ reset: vi.fn() }))

vi.mock('../../hooks/useAgentInstall', () => ({
  // The Node toolchain run is idle, so only the agent's own run can answer the Cancel click.
  useAgentInstall: (_agent: string, lockKey?: string) =>
    lockKey === 'node-toolchain'
      ? { status: 'idle', log: '', install: vi.fn(), reset: vi.fn() }
      : {
          status: 'running',
          log: 'Do you agree to all the source agreements terms? [Y] Yes [N] No:',
          install: vi.fn(),
          reset: install.reset,
        },
  useAgentOperationBusy: () => 'copilot',
}))

vi.mock('../../lib/tauri', () => ({
  openInBrowser: vi.fn(),
  probeInstallToolchain: vi.fn(async () => ({
    node: null,
    npm: false,
    winget: true,
    scoop: false,
    choco: false,
    bun: false,
    pnpm: false,
  })),
}))

import { AgentInstallModal } from './AgentInstallModal'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('AgentInstallModal', () => {
  // An installer stuck on a prompt must not hold the modal and the app-wide lock forever (#235).
  it('stops a running install from the modal', () => {
    const onClose = vi.fn()
    render(<AgentInstallModal agent="copilot" label="Copilot" open onClose={onClose} />)

    // A run already going is shown as it is: opening must not restart it.
    expect(install.reset).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))

    expect(install.reset).toHaveBeenCalledTimes(1)
  })

  it('leaves a running install going in the background when the modal closes', () => {
    const onClose = vi.fn()
    render(<AgentInstallModal agent="copilot" label="Copilot" open onClose={onClose} />)

    fireEvent.click(screen.getByRole('button', { name: 'Continue in the background' }))

    expect(install.reset).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })
})
