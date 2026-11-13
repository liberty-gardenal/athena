import { beforeEach, describe, expect, it, vi } from 'vitest'

import { checkForUpdate, installPendingUpdate, updateErrorKey } from './updater'

const order = vi.hoisted(() => [] as string[])
const flush = vi.hoisted(() => vi.fn(async () => {}))

vi.mock('./tauri/releases', () => ({
  appUpdateCheck: vi.fn(async () => ({
    version: '9.9.9',
    currentVersion: '1.0.0',
    notes: null,
    date: null,
  })),
  appUpdateDownload: vi.fn(async () => {
    order.push('download')
  }),
  installDownloadedRelease: vi.fn(async () => {
    order.push('install')
  }),
  downloadRelease: vi.fn(),
}))
vi.mock('@tauri-apps/plugin-process', () => ({
  relaunch: vi.fn(async () => {
    order.push('relaunch')
  }),
}))
vi.mock('../stores/projectsStore', () => ({ flushProjectsState: flush }))

beforeEach(() => {
  order.length = 0
  flush.mockReset()
  flush.mockImplementation(async () => {
    order.push('flush')
  })
})

describe('installPendingUpdate', () => {
  it('saves the workspace before the installer takes the process down', async () => {
    await checkForUpdate()
    await installPendingUpdate()

    expect(order).toEqual(['download', 'flush', 'install', 'relaunch'])
  })

  it('still installs when the workspace cannot be saved', async () => {
    flush.mockRejectedValueOnce(new Error('disk full'))
    await checkForUpdate()
    await installPendingUpdate()

    expect(order).toEqual(['download', 'install', 'relaunch'])
  })
})

describe('update errors', () => {
  it('names why there is no update in words the person can act on', () => {
    expect(updateErrorKey('update_sign_in')).toBe('prefs.updateSignIn')
    expect(updateErrorKey(new Error('update_not_allowed'))).toBe('prefs.updateNotAllowed')
    expect(updateErrorKey('update_unavailable')).toBe('prefs.updateUnavailable')
    expect(updateErrorKey('network down')).toBeNull()
  })
})
