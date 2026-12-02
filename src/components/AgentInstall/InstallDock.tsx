import { Check, ChevronDown, Download, LoaderCircle, RotateCw, Square, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { stripInstallLogAnsi } from '../../lib/agentInstall'
import { agentLabel } from '../../lib/agentProviders'
import { useT } from '../../lib/i18n'
import {
  cancelInstallJob,
  clearFinishedInstallJobs,
  type InstallJob,
  startInstallJob,
  useInstallJobs,
} from '../../lib/installJobs'
import styles from './InstallDock.module.css'
import { installElapsed } from './InstallProgress'

/** A finished install leaves the dock by itself after this long, unless the panel is open. */
const SUCCESS_LINGER_MS = 12_000

/** What a job installs, removes or updates, by name. */
export function installJobName(job: Pick<InstallJob, 'key' | 'agent'>): string {
  return job.key === 'node-toolchain' ? 'Node.js' : agentLabel(job.agent)
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return now
}

function JobRow({ job, now }: { job: InstallJob; now: number }) {
  const t = useT()
  const [open, setOpen] = useState(job.status === 'failed')
  const logRef = useRef<HTMLPreElement>(null)
  const log = stripInstallLogAnsi(job.log).trim()
  const name = installJobName(job)

  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [log, open])

  const title =
    job.status === 'running'
      ? t(`installDock.${job.scope}Running`, { name })
      : job.status === 'success'
        ? t(`installDock.${job.scope}Done`, { name })
        : t('installDock.failed', { name })

  return (
    <li className={styles.row} data-status={job.status}>
      <div className={styles.rowHead}>
        <span className={styles.rowIcon} aria-hidden="true">
          {job.status === 'running' ? (
            <LoaderCircle size={13} className={styles.spin} />
          ) : job.status === 'success' ? (
            <Check size={13} />
          ) : (
            <X size={13} />
          )}
        </span>
        <span className={styles.rowCopy}>
          <span className={styles.rowTitle}>{title}</span>
          <span className={styles.rowMeta}>
            {[
              job.method.id === 'native' ? t('agentInstall.method.native') : job.method.id,
              installElapsed(job.startedAt, job.endedAt ?? now),
              job.status === 'running' ? t('installDock.usually') : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </span>
        {log ? (
          <button
            type="button"
            className={styles.iconBtn}
            data-open={open}
            onClick={() => setOpen((value) => !value)}
            title={t('installDock.details')}
            aria-label={t('installDock.details')}
            aria-expanded={open}
          >
            <ChevronDown size={13} />
          </button>
        ) : null}
        {job.status === 'failed' ? (
          <button
            type="button"
            className={styles.iconBtn}
            onClick={() => void startInstallJob(job.agent, job.key, job.method, job.scope)}
            title={t('installDock.retry')}
            aria-label={t('installDock.retry')}
          >
            <RotateCw size={13} />
          </button>
        ) : null}
        <button
          type="button"
          className={styles.iconBtn}
          onClick={() => cancelInstallJob(job.key)}
          title={job.status === 'running' ? t('installDock.stop') : t('installDock.remove')}
          aria-label={job.status === 'running' ? t('installDock.stop') : t('installDock.remove')}
        >
          {job.status === 'running' ? <Square size={11} /> : <X size={13} />}
        </button>
      </div>
      {open && log ? (
        <pre ref={logRef} className={styles.log}>
          {log}
        </pre>
      ) : null}
    </li>
  )
}

/**
 * The floating button for everything Athena is installing in the background, and the panel it
 * opens: each run with its time, its log, and a way to stop it or try again. It shows itself only
 * while there is something running or a result nobody has seen yet.
 */
export function InstallDock() {
  const t = useT()
  const jobs = useInstallJobs((state) => state.jobs)
  const [open, setOpen] = useState(false)
  const running = jobs.filter((job) => job.status === 'running')
  const failed = jobs.filter((job) => job.status === 'failed')
  const now = useNow(running.length > 0)

  // A success nobody opened leaves by itself; a failure stays until it is seen.
  useEffect(() => {
    if (open) return
    const done = jobs.filter((job) => job.status === 'success' && job.endedAt)
    if (done.length === 0) return
    const oldest = Math.min(...done.map((job) => job.endedAt ?? 0))
    const timer = window.setTimeout(
      () =>
        useInstallJobs.setState((state) => ({
          jobs: state.jobs.filter(
            (job) =>
              job.status !== 'success' || Date.now() - (job.endedAt ?? 0) < SUCCESS_LINGER_MS,
          ),
        })),
      Math.max(0, oldest + SUCCESS_LINGER_MS - Date.now()) + 50,
    )
    return () => window.clearTimeout(timer)
  }, [jobs, open])

  useEffect(() => {
    if (jobs.length === 0) setOpen(false)
  }, [jobs.length])

  if (jobs.length === 0) return null
  const lead = running[0] ?? failed[0] ?? jobs[0]
  const state = running.length ? 'running' : failed.length ? 'failed' : 'success'
  const label = running.length
    ? t(`installDock.${lead.scope}Running`, { name: installJobName(lead) })
    : failed.length
      ? t('installDock.failed', { name: installJobName(lead) })
      : t(`installDock.${lead.scope}Done`, { name: installJobName(lead) })

  return (
    <div className={styles.dock}>
      {open ? (
        <section className={styles.panel} aria-label={t('installDock.title')}>
          <header className={styles.panelHead}>
            <span className={styles.panelTitle}>{t('installDock.title')}</span>
            {jobs.some((job) => job.status !== 'running') ? (
              <button type="button" className={styles.textBtn} onClick={clearFinishedInstallJobs}>
                {t('installDock.clear')}
              </button>
            ) : null}
            <button
              type="button"
              className={styles.iconBtn}
              onClick={() => setOpen(false)}
              title={t('installDock.close')}
              aria-label={t('installDock.close')}
            >
              <X size={13} />
            </button>
          </header>
          <ul className={styles.list}>
            {jobs.map((job) => (
              <JobRow key={`${job.key}:${job.startedAt}`} job={job} now={now} />
            ))}
          </ul>
          <p className={styles.note}>{t('installDock.note')}</p>
        </section>
      ) : null}
      <button
        type="button"
        className={styles.pill}
        data-state={state}
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        title={t('installDock.title')}
      >
        <span className={styles.pillIcon} aria-hidden="true">
          {state === 'running' ? (
            <LoaderCircle size={13} className={styles.spin} />
          ) : state === 'failed' ? (
            <X size={13} />
          ) : (
            <Check size={13} />
          )}
        </span>
        <span className={styles.pillLabel}>{label}</span>
        {running.length ? (
          <span className={styles.pillTime}>{installElapsed(lead.startedAt, now)}</span>
        ) : null}
        {jobs.length > 1 ? <span className={styles.pillCount}>{jobs.length}</span> : null}
        <Download size={12} className={styles.pillHint} aria-hidden="true" />
      </button>
    </div>
  )
}
