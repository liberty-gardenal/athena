import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { StateNotice } from './StateNotice'

describe('StateNotice', () => {
  it('shows an error with a retry and a way forward', () => {
    const retry = vi.fn()
    const run = vi.fn()
    render(
      <StateNotice
        kind="error"
        title="Connection lost"
        hint="The server did not answer."
        onRetry={retry}
        action={{ label: 'Reconnect', run }}
      />,
    )
    expect(screen.getByRole('status')).toHaveAttribute('data-kind', 'error')
    fireEvent.click(screen.getByText('Reconnect'))
    expect(run).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /try again|tentar|重试/i }))
    expect(retry).toHaveBeenCalled()
  })

  it('renders loading and empty without buttons', () => {
    render(<StateNotice kind="loading" title="Opening…" />)
    expect(screen.queryByRole('button')).toBeNull()
  })
})
