import {
  Folder,
  FolderSearch,
  Grid2X2,
  ShieldCheck,
  SquareTerminal,
  Waypoints,
  Workflow,
  Zap,
} from 'lucide-react'
import { type KeyboardEvent, useEffect, useMemo, useState } from 'react'

import { useRouter9Runtime } from '../../hooks/useRouter9Runtime'
import {
  agentLabel,
  isAgentEnabled,
  resolveAgentCliCommand,
  resolveUnrestrictedFlag,
  useAgentTypes,
} from '../../lib/agentProviders'
import { pickDirectory } from '../../lib/dialog'
import { useT } from '../../lib/i18n'
import { refreshCliLauncher } from '../../lib/tauri'
import { basename, pathSegments } from '../../lib/paths'
import { formatShortcut, isWindows } from '../../lib/platform'
import { DEFAULT_GRID_ID } from '../../lib/projectGrids'
import { router9SupportsAgent } from '../../lib/router9'
import { isShellAgentType, type AgentRuntimeProfile, type AgentType } from '../../lib/types'
import { wslTargetFor } from '../../lib/wsl'
import { getProjectDefaultCwd, useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { AgentInstallButton } from '../AgentInstall/AgentInstallButton'
import { AgentIcon } from '../icons/AgentIcons'
import controls from './controls.module.css'
import { Modal } from './Modal'
import styles from './NewTerminalModal.module.css'
import { RowSelect, type RowSelectOption } from './RowSelect'
import { WslPathPicker } from './WslPathPicker'

const BROWSE_OPTION = '__browse__'
const UNGROUPED_GRID = '__ungrouped__'

function shortenPath(path: string): string {
  const segments = pathSegments(path)
  if (segments.length <= 2) return path
  const separator = path.includes('\\') ? '\\' : '/'
  return `…${separator}${segments.slice(-2).join(separator)}`
}

export function NewTerminalModal() {
  const t = useT()
  const open = useUiStore((s) => s.openModal === 'newTerminal')
  const context = useUiStore((s) => s.modalContext) as {
    projectId?: string
    gridId?: string
    // Callers that need a particular kind of terminal narrow the choice rather than opening a
    // second modal that would drift from this one.
    only?: AgentType[]
    titleKey?: 'term.newTerminalTitle' | 'term.newPlannerTitle'
  } | null
  const closeModal = useUiStore((s) => s.closeModal)
  const createAgentTerminal = useProjectsStore((s) => s.createAgentTerminal)
  const alwaysStartUnrestricted = useProjectsStore((s) => s.preferences.alwaysStartUnrestricted)
  const setPreferences = useProjectsStore((s) => s.setPreferences)
  const project = useProjectsStore((s) =>
    context?.projectId ? (s.projects.find((p) => p.id === context.projectId) ?? null) : null,
  )
  const projects = useProjectsStore((s) => s.projects)
  const enabled = useProjectsStore((s) => s.preferences.enabledAgents)
  const wslEnabled = useProjectsStore((s) => s.preferences.enabledFeatures.wsl)
  const terminalTheme = useProjectsStore(
    (s) => s.preferences.terminalTheme ?? s.preferences.uiTheme,
  )

  const router9 = useRouter9Runtime(open)
  const [useRouter9, setUseRouter9] = useState(false)
  const [type, setType] = useState<AgentType>('claude')
  const [createMore, setCreateMore] = useState(false)
  const [runtimeProfile, setRuntimeProfile] = useState<AgentRuntimeProfile>('lean')
  const [cwd, setCwd] = useState('')
  const [unrestricted, setUnrestricted] = useState<Partial<Record<AgentType, boolean>>>({})
  const [runAsAdmin, setRunAsAdmin] = useState(false)
  const [selectedGridId, setSelectedGridId] = useState(UNGROUPED_GRID)

  // Whether each agent's CLI is on this machine: an agent that is missing says so in the list and
  // offers to install it, instead of opening a terminal that fails with "not installed".
  const [installed, setInstalled] = useState<Partial<Record<AgentType, boolean>>>({})
  const agentTypes = useAgentTypes()
  useEffect(() => {
    if (!open) return
    let alive = true
    for (const agent of agentTypes) {
      const command = isShellAgentType(agent) ? undefined : resolveAgentCliCommand(agent)
      if (!command) continue
      void refreshCliLauncher(command)
        .then((found) => {
          if (alive) setInstalled((current) => ({ ...current, [agent]: Boolean(found) }))
        })
        .catch(() => undefined)
    }
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const only = context?.only
  const isPlannerContext = context?.titleKey === 'term.newPlannerTitle'
  const allAgents = useAgentTypes().map((type) => ({ type, label: agentLabel(type) }))
  const visibleAgents = allAgents.filter(
    (agent) => isAgentEnabled(enabled, agent.type) && (!only || only.includes(agent.type)),
  )
  const defaultType =
    visibleAgents.find((agent) => agent.type === 'claude')?.type ??
    visibleAgents[0]?.type ??
    'shell'
  const selectedAgent = allAgents.find((agent) => agent.type === type) ?? allAgents[0]
  const inheritedCwd = useMemo(() => getProjectDefaultCwd(project, projects), [project, projects])
  const recentFolders = useMemo(() => {
    const folders = new Map<string, { path: string; lastUsedAt: number }>()
    for (const candidate of projects) {
      for (const terminal of candidate.terminals) {
        const paths = [terminal.cwd, ...terminal.tabs.map((tab) => tab.cwd)]
        for (const path of paths) {
          const trimmed = path?.trim()
          if (!trimmed) continue
          const key = trimmed.replace(/[\\/]+$/, '').toLowerCase()
          const lastUsedAt = terminal.lastUsedAt ?? 0
          const previous = folders.get(key)
          if (!previous || lastUsedAt > previous.lastUsedAt) {
            folders.set(key, { path: trimmed, lastUsedAt })
          }
        }
      }
    }
    return [...folders.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt).slice(0, 4)
  }, [projects])

  useEffect(() => {
    if (!open) return
    setCwd(inheritedCwd)
    setType(defaultType)
    setCreateMore(false)
    setRunAsAdmin(false)
    setUseRouter9(router9.config.defaultForNewAgents)
    setUnrestricted({
      shell: alwaysStartUnrestricted,
      claude: alwaysStartUnrestricted,
      codex: alwaysStartUnrestricted,
      copilot: alwaysStartUnrestricted,
      antigravity: alwaysStartUnrestricted,
      opencode: alwaysStartUnrestricted,
      freebuff: alwaysStartUnrestricted,
      mimo: alwaysStartUnrestricted,
      kiro: alwaysStartUnrestricted,
      kimi: alwaysStartUnrestricted,
      grok: alwaysStartUnrestricted,
      codewhale: alwaysStartUnrestricted,
      hermes: alwaysStartUnrestricted,
    })
    setSelectedGridId(context?.gridId ?? UNGROUPED_GRID)
  }, [
    open,
    context?.projectId,
    context?.gridId,
    inheritedCwd,
    defaultType,
    alwaysStartUnrestricted,
    router9.config.defaultForNewAgents,
  ])

  const reset = () => {
    setType(defaultType)
    setCreateMore(false)
    setRuntimeProfile('lean')
    setUseRouter9(false)
    setCwd('')
    setUnrestricted({
      shell: false,
      claude: false,
      codex: false,
      copilot: false,
      antigravity: false,
      opencode: false,
      freebuff: false,
      mimo: false,
      kiro: false,
      kimi: false,
      grok: false,
      codewhale: false,
      hermes: false,
    })
    setRunAsAdmin(false)
    setSelectedGridId(UNGROUPED_GRID)
  }

  // Without a key the injected environment would be empty, so the toggle would silently do nothing.
  const routingAvailable = Boolean(
    router9.config.enabled &&
    router9.config.apiKey.trim() &&
    router9.hasInstall &&
    router9SupportsAgent(type),
  )

  const submit = async () => {
    if (!context?.projectId) return
    const finalName = selectedAgent.label
    const finalCwd = cwd.trim() || inheritedCwd
    const flag = resolveUnrestrictedFlag(type)
    const extraArgs = unrestricted[type] && flag ? [flag] : undefined
    const creation = {
      name: finalName,
      cwd: finalCwd,
      firstTab: {
        type,
        cwd: finalCwd,
        extraArgs,
        runAsAdmin: type === 'shell' && runAsAdmin,
        runtimeProfile,
        useRouter9: routingAvailable && useRouter9,
      },
    }
    setPreferences({ lastTerminalCreation: creation })
    await createAgentTerminal(context.projectId, {
      ...creation,
      gridId: selectedGridId === UNGROUPED_GRID ? undefined : selectedGridId,
    })
    if (createMore) return
    reset()
    closeModal()
  }

  const wslTarget = wslTargetFor(cwd || inheritedCwd, wslEnabled)

  const browse = async () => {
    const dir = await pickDirectory({ defaultPath: cwd || inheritedCwd || undefined })
    if (dir) setCwd(dir)
  }

  const agentOptions: RowSelectOption[] = visibleAgents.map((agent) => ({
    value: agent.type,
    title: agent.label,
    description: installed[agent.type] === false ? t('term.agentNotInstalled') : undefined,
    icon: <AgentIcon type={agent.type} size={17} theme={terminalTheme} />,
  }))
  // Inside WSL the CLI lives in the distro, which this check does not look at.
  const missingCli = !wslTarget && installed[type] === false

  const folderPaths = [inheritedCwd, ...recentFolders.map((folder) => folder.path)].filter(
    (path, index, list) =>
      Boolean(path) &&
      list.findIndex((other) => other.toLowerCase() === path.toLowerCase()) === index,
  )
  const folderOptions: RowSelectOption[] = [
    ...folderPaths.map((path) => ({
      value: path,
      title: basename(path) || path,
      description: path,
      icon: <Folder size={15} />,
    })),
    {
      value: BROWSE_OPTION,
      title: t('term.chooseFolder'),
      icon: <FolderSearch size={15} />,
    },
  ]
  const gridOptions: RowSelectOption[] = [
    { value: UNGROUPED_GRID, title: t('term.gridUngrouped'), icon: <SquareTerminal size={15} /> },
    ...(project?.grids ?? [])
      .filter((grid) => grid.id !== DEFAULT_GRID_ID)
      .map((grid) => ({ value: grid.id, title: grid.name, icon: <Grid2X2 size={15} /> })),
  ]

  const handleShortcut = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
    event.preventDefault()
    if (context?.projectId) void submit()
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        reset()
        closeModal()
      }}
      className={styles.modal}
      title={t(context?.titleKey ?? 'term.newTerminalTitle')}
      width={500}
      footer={
        <>
          <button
            type="button"
            className={styles.createMore}
            aria-pressed={createMore}
            onClick={() => setCreateMore((value) => !value)}
          >
            <span
              className={`${styles.switchTrack} ${createMore ? styles.switchTrackOn : ''}`}
              aria-hidden="true"
            />
            {t('term.createMore')}
          </button>
          <span className={styles.footerFill} />
          <button type="button" className={controls.btn} onClick={closeModal}>
            {t('term.cancel')}
          </button>
          <button
            type="button"
            className={`${controls.btn} ${controls.btnPrimary} ${styles.submitButton}`}
            onClick={() => void submit()}
            disabled={!context?.projectId || missingCli}
          >
            {t('term.openAgent', { agent: selectedAgent.label })}
            <span className={styles.shortcut}>{formatShortcut('Ctrl+↵')}</span>
          </button>
        </>
      }
    >
      <div onKeyDown={handleShortcut}>
        <div className={styles.fields}>
          {isPlannerContext && project ? (
            <div className={styles.contextLine}>
              <span className={styles.contextIcon}>
                <Workflow size={15} />
              </span>
              <span>{t('term.plannerContext', { project: project.name })}</span>
            </div>
          ) : null}

          <div className={styles.field}>
            <span className={styles.fieldLabel}>
              <span className={styles.fieldLabelText}>
                {isPlannerContext ? t('term.plannerLabel') : t('term.agentLabel')}
              </span>
            </span>
            <RowSelect
              field="agent"
              autoFocus
              ariaLabel={t('term.agentLabel')}
              value={type}
              options={agentOptions}
              onChange={(value) => setType(value as AgentType)}
              icon={<AgentIcon type={type} size={17} theme={terminalTheme} />}
              title={selectedAgent.label}
            />
            {missingCli ? (
              <div className={styles.missingCli} role="status">
                <span>{t('term.agentMissing', { agent: selectedAgent.label })}</span>
                <AgentInstallButton
                  nested
                  agent={type}
                  label={selectedAgent.label}
                  onInstalled={() => setInstalled((current) => ({ ...current, [type]: true }))}
                />
              </div>
            ) : null}
          </div>

          {isWindows() && type === 'shell' ? (
            <button
              type="button"
              className={`${styles.permissionToggle} ${runAsAdmin ? styles.permissionToggleActive : ''}`}
              onClick={() => setRunAsAdmin((value) => !value)}
              aria-pressed={runAsAdmin}
            >
              <span className={styles.permissionToggleIcon}>
                <ShieldCheck size={16} />
              </span>
              <span className={styles.permissionToggleCopy}>
                <span className={styles.permissionToggleTitle}>{t('term.runAsAdmin')}</span>
                <span className={styles.permissionToggleDescription}>
                  {t('term.runAsAdminDescription')}
                </span>
              </span>
              <span className={styles.permissionToggleState}>
                {runAsAdmin ? t('term.unrestrictedOn') : t('term.unrestrictedOff')}
              </span>
            </button>
          ) : null}

          <div className={styles.field}>
            <span className={styles.fieldLabel}>
              <span className={styles.fieldLabelText}>{t('term.folderLabel')}</span>
              <button type="button" className={styles.fieldAction} onClick={() => void browse()}>
                {t('term.chooseFolder')}
              </button>
              <WslPathPicker onPick={setCwd} triggerClassName={styles.fieldAction} />
            </span>
            <RowSelect
              field="folder"
              ariaLabel={t('term.folderLabel')}
              value={cwd}
              options={folderOptions}
              onChange={(value) => {
                if (value === BROWSE_OPTION) void browse()
                else setCwd(value)
              }}
              icon={<Folder size={15} />}
              title={basename(cwd) || cwd || t('term.shellDefaultPlaceholder')}
              side={cwd ? shortenPath(cwd) : undefined}
            />
            {wslTarget ? (
              <span className={controls.wslHint}>
                {t('crud.wslHint', { distro: wslTarget.distro })}
              </span>
            ) : null}
          </div>
        </div>

        <details className={styles.advanced}>
          <summary>
            {t('term.advancedOptions')}
            <span className={styles.advancedHint}>{t('term.advancedHint')}</span>
          </summary>
          <div className={styles.advancedBody}>
            {project && gridOptions.length > 1 ? (
              <div className={styles.field}>
                <span className={styles.fieldLabel}>
                  <span className={styles.fieldLabelText}>{t('term.gridLabel')}</span>
                </span>
                <RowSelect
                  field="grid"
                  ariaLabel={t('term.gridLabel')}
                  value={selectedGridId}
                  options={gridOptions}
                  onChange={setSelectedGridId}
                  icon={
                    selectedGridId === UNGROUPED_GRID ? (
                      <SquareTerminal size={15} />
                    ) : (
                      <Grid2X2 size={15} />
                    )
                  }
                  title={
                    gridOptions.find((option) => option.value === selectedGridId)?.title ??
                    t('term.gridUngrouped')
                  }
                />
              </div>
            ) : null}
            {resolveUnrestrictedFlag(type) ? (
              <>
                <button
                  type="button"
                  className={`${styles.permissionToggle} ${unrestricted[type] ? styles.permissionToggleActive : ''}`}
                  onClick={() => setUnrestricted((value) => ({ ...value, [type]: !value[type] }))}
                  aria-pressed={unrestricted[type]}
                >
                  <span className={styles.permissionToggleIcon}>
                    <Zap size={16} />
                  </span>
                  <span className={styles.permissionToggleCopy}>
                    <span className={styles.permissionToggleTitle}>{t('term.unrestricted')}</span>
                    <span className={styles.permissionToggleDescription}>
                      {t('term.unrestrictedDescription')}
                    </span>
                  </span>
                  <span className={styles.permissionToggleState}>
                    {unrestricted[type] ? t('term.unrestrictedOn') : t('term.unrestrictedOff')}
                  </span>
                </button>
                <label className={styles.checkboxLine}>
                  <input
                    type="checkbox"
                    checked={alwaysStartUnrestricted}
                    onChange={(event) =>
                      setPreferences({ alwaysStartUnrestricted: event.target.checked })
                    }
                  />
                  <span>{t('term.alwaysUnrestricted')}</span>
                </label>
              </>
            ) : null}

            {routingAvailable ? (
              <>
                <button
                  type="button"
                  className={`${styles.permissionToggle} ${useRouter9 ? styles.permissionToggleActive : ''}`}
                  onClick={() => setUseRouter9((value) => !value)}
                  aria-pressed={useRouter9}
                >
                  <span className={styles.permissionToggleIcon}>
                    <Waypoints size={16} />
                  </span>
                  <span className={styles.permissionToggleCopy}>
                    <span className={styles.permissionToggleTitle}>{t('router9.routeToggle')}</span>
                    <span className={styles.permissionToggleDescription}>
                      {t('router9.routeToggleDesc')}
                    </span>
                  </span>
                  <span className={styles.permissionToggleState}>
                    {useRouter9 ? t('term.unrestrictedOn') : t('term.unrestrictedOff')}
                  </span>
                </button>

                {useRouter9 && !router9.status?.running ? (
                  <button
                    type="button"
                    className={styles.router9Start}
                    disabled={router9.busy}
                    onClick={() => void router9.start().catch(() => undefined)}
                  >
                    {router9.busy ? t('router9.starting') : t('router9.stoppedStart')}
                  </button>
                ) : null}

                <label className={styles.checkboxLine}>
                  <input
                    type="checkbox"
                    checked={router9.config.defaultForNewAgents}
                    onChange={(event) =>
                      setPreferences({
                        router9: { ...router9.config, defaultForNewAgents: event.target.checked },
                      })
                    }
                  />
                  <span>{t('router9.alwaysRoute')}</span>
                </label>
              </>
            ) : null}

            {!isShellAgentType(type) ? (
              <div className={controls.field}>
                <span className={controls.label}>{t('term.runtimeProfile')}</span>
                <div className={controls.pillRow}>
                  {(['full', 'lean', 'diagnostic'] as const).map((profile) => (
                    <button
                      key={profile}
                      type="button"
                      className={`${controls.pill} ${runtimeProfile === profile ? controls.pillActive : ''}`}
                      onClick={() => setRuntimeProfile(profile)}
                      title={t(`term.runtimeProfile.${profile}.desc`)}
                    >
                      {t(`term.runtimeProfile.${profile}`)}
                    </button>
                  ))}
                </div>
                <span className={controls.hint}>
                  {t(`term.runtimeProfile.${runtimeProfile}.desc`)}
                </span>
              </div>
            ) : null}

            <div className={controls.field}>
              <label className={controls.label} htmlFor="new-terminal-path">
                {t('term.folderCwd')}
              </label>
              <input
                id="new-terminal-path"
                className={styles.pathInput}
                value={cwd}
                onChange={(event) => setCwd(event.target.value)}
                placeholder={inheritedCwd || t('term.shellDefaultPlaceholder')}
              />
            </div>
          </div>
        </details>
      </div>
    </Modal>
  )
}
