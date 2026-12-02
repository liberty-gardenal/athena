import { useCallback, useRef, useSyncExternalStore } from 'react'

import type { InstallMethod } from '../lib/agentInstall'
import {
  acquireAgentOperation,
  cancelInstallJob,
  installBusyKey,
  type InstallJobScope,
  type InstallShadowConflict,
  type InstallTarget,
  releaseAgentOperation,
  startInstallJob,
  subscribeInstallBusy,
  trimInstallLog,
  useInstallJobs,
} from '../lib/installJobs'
import type { AgentType } from '../lib/types'

export { INSTALL_QUIET_MS, INSTALL_TIMEOUT_MS } from '../lib/installJobs'
export { acquireAgentOperation, releaseAgentOperation, trimInstallLog }

export type AgentInstallStatus = 'idle' | 'running' | 'success' | 'failed'
export type AgentInstallShadowConflict = InstallShadowConflict
export type AgentInstallTarget = InstallTarget & {
  /** Which kind of run this screen starts and follows; an install by default. */
  scope?: InstallJobScope
}

/** The agent whose install/uninstall is running right now, or null when nothing is. */
export function useAgentOperationBusy(): string | null {
  return useSyncExternalStore(subscribeInstallBusy, installBusyKey)
}

/**
 * A screen's view of one background installer run (see `lib/installJobs`). The run belongs to the
 * app, not to the screen: leaving the screen does not stop it, and coming back shows it again
 * while it runs. A finished run is only reported to the screens that were there when it ended.
 *
 * `lockKey` identifies the run that holds the app-wide lock. It defaults to the agent, and only
 * differs when the same screen also installs something else for that agent — the Node toolchain —
 * which must not look like the agent's own run or the two would be allowed to run together.
 */
export function useAgentInstall(
  agent: AgentType,
  lockKey: string = agent,
  target?: AgentInstallTarget,
) {
  const targetCwd = target?.cwd ?? null
  const scope = target?.scope ?? 'install'
  const mountedAt = useRef(Date.now())
  const job = useInstallJobs((state) =>
    state.jobs.find(
      (entry) =>
        entry.key === lockKey &&
        entry.scope === scope &&
        (entry.status === 'running' || (entry.endedAt ?? 0) >= mountedAt.current),
    ),
  )

  const install = useCallback(
    (method: InstallMethod) => startInstallJob(agent, lockKey, method, scope, { cwd: targetCwd }),
    [agent, lockKey, scope, targetCwd],
  )

  /** Stops the run when it is this screen's kind, and clears its result. */
  const reset = useCallback(() => {
    const current = useInstallJobs.getState().jobs.find((entry) => entry.key === lockKey)
    if (current?.scope === scope) cancelInstallJob(lockKey)
  }, [lockKey, scope])

  return {
    status: (job?.status ?? 'idle') as AgentInstallStatus,
    log: job?.log ?? '',
    shadowConflict: job?.shadowConflict ?? null,
    startedAt: job?.startedAt ?? null,
    install,
    reset,
  }
}
