import { Cloud, Github, Loader2, LogOut, Mail, RefreshCw, Trash2, UserRound } from 'lucide-react'
import { useEffect, useState } from 'react'

import { normalizeRepoUrl } from '../../lib/cloudDocuments'
import { useT } from '../../lib/i18n'
import {
  type CloudDeviceStart,
  cloudSyncDeleteAccount,
  cloudSyncDeviceFinish,
  cloudSyncDeviceStart,
  cloudSyncLogout,
  cloudSyncPassword,
  openInBrowser,
} from '../../lib/tauri'
import { useCloudSyncStore } from '../../stores/cloudSyncStore'
import { useProjectsStore } from '../../stores/projectsStore'
import styles from './SyncModal.module.css'

const ELSEWHERE_SESSIONS = 8

type Busy = null | 'github' | 'password' | 'sync' | 'logout' | 'delete'

/** A browser link for a repo, only for hosts reachable over https. */
function repoLink(repoUrl: string | null): string | null {
  const key = normalizeRepoUrl(repoUrl)
  return key && /^[a-z0-9.-]+\.[a-z]{2,}\//.test(key) ? `https://${key}` : null
}

export function CloudAccountCard({
  open,
  formatWhen,
  mapError,
  onError,
  onNotice,
}: {
  open: boolean
  formatWhen: (ms: number | null | undefined) => string
  mapError: (raw: unknown) => string
  onError: (message: string | null) => void
  onNotice: (message: string | null) => void
}) {
  const t = useT()
  const status = useCloudSyncStore((s) => s.status)
  const syncing = useCloudSyncStore((s) => s.syncing)
  const lastSyncAt = useCloudSyncStore((s) => s.lastSyncAt)
  const syncError = useCloudSyncStore((s) => s.error)
  const projectsElsewhere = useCloudSyncStore((s) => s.projectsElsewhere)
  const sessionsElsewhere = useCloudSyncStore((s) => s.sessionsElsewhere)
  const setStatus = useCloudSyncStore((s) => s.setStatus)
  const refreshStatus = useCloudSyncStore((s) => s.refreshStatus)
  const syncNow = useCloudSyncStore((s) => s.syncNow)
  const clearRemote = useCloudSyncStore((s) => s.clearRemote)
  const displayName = useProjectsStore((s) => s.preferences.displayName)
  const setPreferences = useProjectsStore((s) => s.setPreferences)

  const [busy, setBusy] = useState<Busy>(null)
  const [deviceStart, setDeviceStart] = useState<CloudDeviceStart | null>(null)
  const [creating, setCreating] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [guestName, setGuestName] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)

  useEffect(() => {
    if (!open) return
    setDeviceStart(null)
    setPassword('')
    setConfirmDelete(false)
    setGuestName(displayName ?? '')
    void refreshStatus()
    // Only on open; typing the guest name must not be reset by a preference change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, refreshStatus])

  useEffect(() => {
    if (syncError) onError(mapError(syncError))
    // Reported once per new error; the callbacks are recreated on every parent render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncError])

  const run = async (kind: Busy, work: () => Promise<void>) => {
    setBusy(kind)
    onError(null)
    onNotice(null)
    try {
      await work()
    } catch (error) {
      onError(mapError(error))
    } finally {
      setBusy(null)
      setDeviceStart(null)
    }
  }

  const afterSignIn = async (next: Awaited<ReturnType<typeof cloudSyncPassword>>) => {
    setStatus(next)
    setPassword('')
    await syncNow()
  }

  const onGithub = () =>
    run('github', async () => {
      const start = await cloudSyncDeviceStart()
      setDeviceStart(start)
      void openInBrowser(start.verification_uri)
      await afterSignIn(await cloudSyncDeviceFinish(start))
    })

  const onPassword = () =>
    run('password', async () => {
      await afterSignIn(
        await cloudSyncPassword({
          email,
          password,
          name: creating ? name : undefined,
          register: creating,
        }),
      )
    })

  const onGuest = () => {
    const value = guestName.trim()
    if (!value) return
    setPreferences({ displayName: value })
    onNotice(t('sync.account.guestActive', { name: value }))
  }

  const onLogout = () =>
    run('logout', async () => {
      setStatus(await cloudSyncLogout())
      clearRemote()
    })

  const onDelete = () =>
    run('delete', async () => {
      setStatus(await cloudSyncDeleteAccount())
      clearRemote()
      setConfirmDelete(false)
      onNotice(t('sync.account.deleted'))
    })

  const connected = status?.connected ?? false
  const passwordReady = email.trim().includes('@') && password.length >= (creating ? 8 : 1)

  return (
    <section className={styles.card}>
      <header className={styles.cardHead}>
        <span className={styles.cardIcon}>
          <Cloud size={18} />
        </span>
        <div className={styles.cardTitleWrap}>
          <h3 className={styles.cardTitle}>{t('sync.account.title')}</h3>
          {connected ? (
            <span className={styles.connected}>
              <span className={styles.dot} />
              {t('sync.cloud.connectedAs', { login: status?.login ?? '—' })}
              {status?.provider === 'github'
                ? ` · ${t('sync.account.viaGithub')}`
                : status?.provider === 'email'
                  ? ` · ${t('sync.account.viaEmail')}`
                  : ''}
            </span>
          ) : (
            <p className={styles.cardDesc}>{t('sync.account.desc')}</p>
          )}
        </div>
      </header>

      {connected ? (
        <>
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.btnPrimary}
              disabled={syncing || busy !== null}
              onClick={() => {
                onError(null)
                void syncNow()
              }}
            >
              {syncing ? <Loader2 size={14} className={styles.spin} /> : <RefreshCw size={14} />}
              {syncing ? t('sync.account.syncing') : t('sync.account.syncNow')}
            </button>
          </div>
          <div className={styles.meta}>
            <span>{t('sync.account.lastSync', { when: formatWhen(lastSyncAt) })}</span>
          </div>

          <div className={styles.elsewhere}>
            <h4 className={styles.elsewhereTitle}>{t('sync.account.elsewhereProjects')}</h4>
            {projectsElsewhere.length ? (
              <ul className={styles.elsewhereList}>
                {projectsElsewhere.map((project) => {
                  const link = repoLink(project.repoUrl)
                  return (
                    <li key={`${project.device}:${project.key}`} className={styles.elsewhereItem}>
                      <span className={styles.elsewhereName}>{project.name}</span>
                      <span className={styles.elsewhereMeta}>
                        {t('sync.account.onDevice', { device: project.deviceLabel })}
                      </span>
                      {link ? (
                        <button
                          type="button"
                          className={styles.link}
                          onClick={() => void openInBrowser(link)}
                        >
                          {t('sync.account.openRepo')}
                        </button>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            ) : (
              <p className={styles.hint}>{t('sync.account.nothingElsewhere')}</p>
            )}

            <h4 className={styles.elsewhereTitle}>{t('sync.account.elsewhereSessions')}</h4>
            {sessionsElsewhere.length ? (
              <ul className={styles.elsewhereList}>
                {sessionsElsewhere.slice(0, ELSEWHERE_SESSIONS).map((session) => (
                  <li key={session.id} className={styles.elsewhereItem}>
                    <span className={styles.elsewhereName} title={session.summary}>
                      {session.title}
                    </span>
                    <span className={styles.elsewhereMeta}>
                      {session.projectName} · {session.deviceLabel} ·{' '}
                      {formatWhen(session.modifiedAt)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className={styles.hint}>{t('sync.account.nothingElsewhere')}</p>
            )}
          </div>

          {confirmDelete ? (
            <div className={styles.confirm}>
              <p>{t('sync.account.confirmDelete')}</p>
              <div className={styles.confirmActions}>
                <button
                  type="button"
                  className={styles.btnGhost}
                  onClick={() => setConfirmDelete(false)}
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  className={styles.btnPrimary}
                  disabled={busy !== null}
                  onClick={onDelete}
                >
                  {t('sync.account.deleteAccount')}
                </button>
              </div>
            </div>
          ) : null}

          <div className={styles.cardFooter}>
            <button
              type="button"
              className={styles.linkDanger}
              disabled={busy !== null}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={12} />
              {t('sync.account.deleteAccount')}
            </button>
            <button
              type="button"
              className={styles.linkDanger}
              disabled={busy !== null}
              onClick={onLogout}
            >
              <LogOut size={12} />
              {t('sync.account.signOut')}
            </button>
          </div>
        </>
      ) : deviceStart ? (
        <div className={styles.deviceFlow}>
          <p className={styles.hint}>{t('sync.cloud.codeHint')}</p>
          <span className={styles.deviceCode}>{deviceStart.user_code}</span>
          <button
            type="button"
            className={styles.link}
            onClick={() => void openInBrowser(deviceStart.verification_uri)}
          >
            {t('sync.cloud.openGithub')}
          </button>
          <p className={styles.hint}>{t('sync.cloud.waiting')}</p>
        </div>
      ) : (
        <div className={styles.connectForm}>
          {status?.github_enabled ? (
            <>
              <button
                type="button"
                className={styles.btnPrimary}
                disabled={busy !== null}
                onClick={onGithub}
              >
                {busy === 'github' ? (
                  <Loader2 size={14} className={styles.spin} />
                ) : (
                  <Github size={14} />
                )}
                {t('sync.account.github')}
              </button>
              <span className={styles.divider}>{t('sync.account.or')}</span>
            </>
          ) : null}

          <form
            className={styles.accountForm}
            onSubmit={(event) => {
              event.preventDefault()
              if (passwordReady && busy === null) void onPassword()
            }}
          >
            {creating ? (
              <input
                className={styles.input}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t('sync.account.name')}
                autoComplete="name"
              />
            ) : null}
            <input
              className={styles.input}
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder={t('sync.account.email')}
              autoComplete="email"
              spellCheck={false}
            />
            <input
              className={styles.input}
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={creating ? t('sync.account.passwordNew') : t('sync.account.password')}
              autoComplete={creating ? 'new-password' : 'current-password'}
            />
            <button
              type="submit"
              className={status?.github_enabled ? styles.btn : styles.btnPrimary}
              disabled={busy !== null || !passwordReady}
            >
              {busy === 'password' ? (
                <Loader2 size={14} className={styles.spin} />
              ) : (
                <Mail size={14} />
              )}
              {creating ? t('sync.account.createAccount') : t('sync.account.signIn')}
            </button>
            <button type="button" className={styles.link} onClick={() => setCreating(!creating)}>
              {creating ? t('sync.account.switchToSignIn') : t('sync.account.switchToCreate')}
            </button>
          </form>

          <span className={styles.divider}>{t('sync.account.or')}</span>

          <div className={styles.guestRow}>
            <input
              className={styles.input}
              value={guestName}
              onChange={(event) => setGuestName(event.target.value)}
              placeholder={t('sync.account.guestName')}
              autoComplete="nickname"
              onKeyDown={(event) => {
                if (event.key === 'Enter') onGuest()
              }}
            />
            <button
              type="button"
              className={styles.btnGhost}
              disabled={!guestName.trim()}
              onClick={onGuest}
            >
              <UserRound size={14} />
              {t('sync.account.guest')}
            </button>
          </div>
          <p className={styles.hint}>{t('sync.account.guestHint')}</p>
        </div>
      )}
    </section>
  )
}
