import { Check, Download, LoaderCircle, X } from 'lucide-react'
import { useEffect, useRef } from 'react'

import { ESSENTIAL_AGENTS, stripInstallLogAnsi } from '../../lib/agentInstall'
import { useT } from '../../lib/i18n'
import {
  startEssentialsInstall,
  stopEssentialsInstall,
  useInstallJobs,
} from '../../lib/installJobs'
import type { AgentType } from '../../lib/types'
import styles from './agentActions.module.css'
import { InstallProgress } from './InstallProgress'

/**
 * Installs the essential agents that are missing (Claude, Codex, Antigravity, Kimi), one after the
 * other. The agents cannot ship inside Athena's own installer (most are not redistributable), so
 * this is the one-click equivalent. The queue belongs to the app (`lib/installJobs`): it keeps
 * going when this screen closes, and the install dock shows it meanwhile.
 */
export function EssentialsInstaller({
  missing,
  labels,
  autoStart,
  onInstalled,
}: {
  /** Essential agents not found on this machine. */
  missing: AgentType[]
  labels: Partial<Record<AgentType, string>>
  /** Start by itself the first time there is something to install. */
  autoStart: boolean
  onInstalled: (agent: AgentType) => void
}) {
  const t = useT()
  const steps = useInstallJobs((state) => state.essentials.steps)
  const running = useInstallJobs((state) => state.essentials.running)
  const current = useInstallJobs((state) => state.jobs.find((job) => job.status === 'running'))
  const autoStarted = useRef(false)
  const reported = useRef(new Set<AgentType>())

  useEffect(() => {
    if (!autoStart || autoStarted.current || missing.length === 0) return
    autoStarted.current = true
    void startEssentialsInstall(missing)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart, missing.length])

  useEffect(() => {
    for (const agent of ESSENTIAL_AGENTS) {
      if (steps[agent] !== 'done' || reported.current.has(agent)) continue
      reported.current.add(agent)
      onInstalled(agent)
    }
  }, [steps, onInstalled])

  const shown = ESSENTIAL_AGENTS.filter((agent) => steps[agent] || missing.includes(agent))
  if (shown.length === 0) return null
  const failed = shown.filter((agent) => steps[agent] === 'failed')
  const lines = running && current ? stripInstallLogAnsi(current.log).trim().split('\n') : []
  const line = lines[lines.length - 1]?.slice(0, 120) ?? ''

  return (
    <div className={styles.essentials} role="status">
      <div className={styles.essentialsHead}>
        <span className={styles.essentialsTitle}>
          {running ? t('agentInstall.essentialsRunning') : t('agentInstall.essentialsTitle')}
        </span>
        {running ? (
          <button type="button" className={styles.installBtn} onClick={stopEssentialsInstall}>
            {t('agentInstall.essentialsStop')}
          </button>
        ) : (
          <button
            type="button"
            className={styles.installBtn}
            onClick={() => void startEssentialsInstall(failed.length ? failed : missing)}
            disabled={missing.length === 0}
          >
            <Download size={13} />
            {failed.length
              ? t('agentInstall.essentialsRetry')
              : t('agentInstall.essentialsInstall')}
          </button>
        )}
      </div>
      <ul className={styles.essentialsList}>
        {shown.map((agent) => {
          const state = steps[agent] ?? 'pending'
          return (
            <li key={agent} className={styles.essentialsItem} data-state={state}>
              {state === 'running' ? (
                <LoaderCircle size={12} className={styles.essentialsSpin} />
              ) : state === 'done' ? (
                <Check size={12} />
              ) : state === 'failed' ? (
                <X size={12} />
              ) : (
                <span className={styles.essentialsDot} />
              )}
              {labels[agent] ?? agent}
            </li>
          )
        })}
      </ul>
      {running && current ? <InstallProgress startedAt={current.startedAt} /> : null}
      {running ? <p className={styles.essentialsLine}>{t('agentInstall.background')}</p> : null}
      {running && line ? <p className={styles.essentialsLine}>{line}</p> : null}
      {!running && failed.length ? (
        <p className={styles.essentialsLine}>{t('agentInstall.essentialsFailed')}</p>
      ) : null}
    </div>
  )
}
