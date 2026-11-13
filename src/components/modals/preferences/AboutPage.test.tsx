import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { version as CURRENT } from '../../../../package.json'
import { fetchAthenaReleases } from '../../../lib/releases'
import { openInBrowser } from '../../../lib/tauri/filesystem'
import { EMPTY_PROJECTS_FILE } from '../../../lib/types'
import { installRelease } from '../../../lib/updater'
import { useProjectsStore } from '../../../stores/projectsStore'
import { AboutPage } from './AboutPage'

// The running version and the package version are the same here, so the page agrees with itself
// whichever one it reads first.
vi.mock('@tauri-apps/api/app', async () => ({
  getVersion: vi.fn(async () => (await import('../../../../package.json')).version),
  getTauriVersion: vi.fn(async () => '2.8.0'),
}))

vi.mock('../../../lib/tauri/filesystem', () => ({
  openInBrowser: vi.fn(async () => {}),
  openDataFolder: vi.fn(async () => {}),
  openLogsFolder: vi.fn(async () => {}),
}))

vi.mock('../../../lib/backup', () => ({
  exportProfileState: vi.fn(async () => ({ skipped: [], embeddedImages: 0, imageLinksKept: [] })),
  announceBackup: vi.fn(),
}))

vi.mock('../../../lib/dialog', () => ({
  saveFile: vi.fn(async () => 'C:/backups/athena.zip'),
}))

vi.mock('../../../lib/updater', () => ({
  checkForUpdate: vi.fn(async () => null),
  installPendingUpdate: vi.fn(async () => {}),
  installRelease: vi.fn(() => new Promise<void>(() => {})),
}))

vi.mock('../../../lib/releases', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/releases')>()),
  fetchAthenaReleases: vi.fn(async () => [
    {
      version: (await import('../../../../package.json')).version,
      publishedAt: '2026-11-13T12:00:00Z',
      installable: true,
    },
    { version: '1.6.0', publishedAt: '2026-08-17T12:00:00Z', installable: true },
    { version: '1.2.3', publishedAt: '2026-07-01T12:00:00Z', installable: false },
  ]),
}))

describe('AboutPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useProjectsStore.setState({ ...structuredClone(EMPTY_PROJECTS_FILE), hydrated: true })
  })

  it('introduces the creator with a photo and links to their profiles', async () => {
    render(<AboutPage />)
    expect(screen.getByText('Kauã Miguel')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Kauã Miguel' })).toBeInTheDocument()
    expect(await screen.findByText('com.libertygardenal.athena · Tauri 2.8.0')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Instagram' }))
    expect(openInBrowser).toHaveBeenCalledWith('https://www.instagram.com/kc1t_dev')
  })

  it('opens the contribution pages on GitHub', () => {
    render(<AboutPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Open a pull request' }))
    fireEvent.click(screen.getByRole('button', { name: 'Report a bug' }))
    expect(openInBrowser).toHaveBeenCalledWith('https://github.com/liberty-gardenal/athena/compare')
    expect(openInBrowser).toHaveBeenCalledWith(
      'https://github.com/liberty-gardenal/athena/issues/new?template=bug_report.yml',
    )
  })

  it('lists only older releases and asks before installing one', async () => {
    render(<AboutPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Show older versions' }))

    const older = await screen.findByText('v1.6.0')
    expect(fetchAthenaReleases).toHaveBeenCalledTimes(1)
    const list = older.closest('ul') as HTMLElement
    expect(within(list).queryByText(`v${CURRENT}`)).not.toBeInTheDocument()
    const row = older.closest('li') as HTMLElement

    fireEvent.click(within(row).getByRole('button', { name: 'Install' }))
    expect(within(row).getByText(/export a backup first/)).toBeInTheDocument()
    expect(installRelease).not.toHaveBeenCalled()

    fireEvent.click(within(row).getByRole('button', { name: 'Install v1.6.0' }))
    expect(installRelease).toHaveBeenCalledWith('1.6.0', expect.any(Function))
    expect(await within(row).findByText('Downloading v1.6.0… 0%')).toBeInTheDocument()
  })

  it('sends releases the updater cannot install to their GitHub page', async () => {
    render(<AboutPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Show older versions' }))
    const row = (await screen.findByText('v1.2.3')).closest('li') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: 'Download' }))
    expect(openInBrowser).toHaveBeenCalledWith(
      'https://github.com/liberty-gardenal/athena/releases/tag/v1.2.3',
    )
    expect(installRelease).not.toHaveBeenCalled()
  })
})
