import { Folder, FolderOpen, Network, Palette, Terminal } from 'lucide-react'
import { useEffect, useState } from 'react'

import { pickDirectory } from '../../lib/dialog'
import { AGENT_SANDBOX_ENABLED } from '../../lib/featureFlags'
import { useT } from '../../lib/i18n'
import { agentLabel, resolveAgentCliCommand } from '../../lib/agentProviders'
import { folderProjectName, QUICK_START_AGENTS } from '../../lib/quickStartProject'
import {
  cloneGithubRepo,
  githubLinkFolder,
  readProjectMarker,
  refreshCliLauncher,
} from '../../lib/tauri'
import { GROUP_COLORS, type Project } from '../../lib/types'
import { wslTargetFor } from '../../lib/wsl'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { Dropdown } from '../ui/Dropdown'
import { ColorPalettePopover } from './ColorPalettePopover'
import controls from './controls.module.css'
import quick from './NewProjectModal.module.css'
import { GithubRepoField, type RepoLinkMode } from './GithubRepoField'
import { ImageInput } from './ImageInput'
import { Modal } from './Modal'
import { WslPathPicker } from './WslPathPicker'

export function NewProjectModal() {
  const t = useT()
  const open = useUiStore((s) => s.openModal === 'newProject')
  const context = useUiStore((s) => s.modalContext) as {
    groupId?: string | null
    defaultCwd?: string
  } | null
  const closeModal = useUiStore((s) => s.closeModal)
  const createProject = useProjectsStore((s) => s.createProject)
  const setProjectDefaultCwd = useProjectsStore((s) => s.setProjectDefaultCwd)
  const setActiveProject = useProjectsStore((s) => s.setActiveProject)
  const openModal = useUiStore((s) => s.openModal_)
  const setActiveView = useUiStore((s) => s.setActiveView)
  const pushToast = useUiStore((s) => s.pushToast)
  const groups = useProjectsStore((s) => s.groups)
  const createAgentTerminal = useProjectsStore((s) => s.createAgentTerminal)
  const enabledAgents = useProjectsStore((s) => s.preferences.enabledAgents)
  const [quickBusy, setQuickBusy] = useState(false)

  const [name, setName] = useState('')
  const [color, setColor] = useState<string>(GROUP_COLORS[0])
  const [iconUrl, setIconUrl] = useState('')
  const [defaultCwd, setDefaultCwd] = useState('')
  const [githubUrl, setGithubUrl] = useState('')
  const [linkMode, setLinkMode] = useState<RepoLinkMode>('clone')
  const [firstCommit, setFirstCommit] = useState(true)
  const [folderMatchesRepo, setFolderMatchesRepo] = useState(false)
  const [mode, setMode] = useState<'standard' | 'agentSandbox'>('standard')
  const [groupId, setGroupId] = useState<string | null>(context?.groupId ?? null)
  const [isColorPopoverOpen, setIsColorPopoverOpen] = useState(false)
  const [detectedConfig, setDetectedConfig] = useState<Project | null>(null)
  const wslEnabled = useProjectsStore((s) => s.preferences.enabledFeatures.wsl)
  const wslTarget = wslTargetFor(defaultCwd, wslEnabled)

  useEffect(() => {
    if (open && context?.defaultCwd) setDefaultCwd(context.defaultCwd)
  }, [open, context?.defaultCwd])

  const reset = () => {
    setName('')
    setColor(GROUP_COLORS[0])
    setIconUrl('')
    setDefaultCwd('')
    setGithubUrl('')
    setLinkMode('clone')
    setFirstCommit(true)
    setFolderMatchesRepo(false)
    setMode('standard')
    setGroupId(context?.groupId ?? null)
    setIsColorPopoverOpen(false)
    setDetectedConfig(null)
  }

  const checkForDetectedConfig = async (directory: string) => {
    setDetectedConfig(null)
    try {
      const raw = await readProjectMarker(directory)
      if (!raw) return
      const parsed = JSON.parse(raw) as Partial<Project>
      if (parsed && typeof parsed.name === 'string' && Array.isArray(parsed.terminals)) {
        setDetectedConfig(parsed as Project)
      }
    } catch {
      /* marker missing/corrupted — falls back to the normal creation flow */
    }
  }

  const browse = async () => {
    const directory = await pickDirectory({ defaultPath: defaultCwd || undefined })
    if (!directory) return
    setDefaultCwd(directory)
    // The folder's own name is what most projects are called.
    if (!name.trim()) setName(folderProjectName(directory))
    void checkForDetectedConfig(directory)
  }

  /**
   * The short way in: pick the folder and get a project named after it with a chat already open,
   * on the first of the main agents that is installed. With none installed, the agent picker
   * opens instead, which offers to install one.
   */
  const quickStart = async () => {
    const directory = await pickDirectory({ defaultPath: defaultCwd || undefined })
    if (!directory) return
    setQuickBusy(true)
    try {
      const project = createProject({
        name: folderProjectName(directory),
        mode: 'standard',
        color,
        groupId,
        defaultCwd: directory,
      })
      setActiveProject(project.id)
      let agent: (typeof QUICK_START_AGENTS)[number] | null = null
      for (const candidate of QUICK_START_AGENTS) {
        if (enabledAgents[candidate] === false) continue
        const command = resolveAgentCliCommand(candidate)
        const found = command ? await refreshCliLauncher(command).catch(() => null) : null
        if (found) {
          agent = candidate
          break
        }
      }
      reset()
      if (!agent) {
        openModal('newTerminal', { projectId: project.id })
        return
      }
      await createAgentTerminal(project.id, {
        name: agentLabel(agent),
        cwd: directory,
        firstTab: { type: agent, cwd: directory },
      })
      closeModal()
    } finally {
      setQuickBusy(false)
    }
  }

  const pickDistroPath = (path: string) => {
    setDefaultCwd(path)
    void checkForDetectedConfig(path)
  }

  const restoreDetected = () => {
    if (!detectedConfig) return
    const project = useProjectsStore.getState().importProjectFromFile(detectedConfig, groupId)
    setActiveProject(project.id)
    closeModal()
    reset()
  }

  const submit = async () => {
    const trimmed = name.trim()
    if (!trimmed) return
    if (mode === 'agentSandbox' && !defaultCwd.trim()) return
    const trimmedGithub = mode === 'agentSandbox' ? '' : githubUrl.trim()
    const folder = defaultCwd.trim()
    // The chosen folder is the project: it is already this repository, or it gets linked to it.
    if (trimmedGithub && folder && (folderMatchesRepo || linkMode === 'link')) {
      const project = createProject({
        name: trimmed,
        mode,
        color,
        iconUrl: iconUrl.trim() || undefined,
        groupId,
        defaultCwd: folder,
        githubUrl: trimmedGithub,
      })
      const shouldCommit = !folderMatchesRepo && firstCommit
      const linkNeeded = !folderMatchesRepo
      reset()
      setActiveProject(project.id)
      openModal('newTerminal', { projectId: project.id })
      if (!linkNeeded) return
      try {
        const outcome = await githubLinkFolder({
          folder,
          url: trimmedGithub,
          firstCommit: shouldCommit,
        })
        if (outcome.blockedFiles.length) {
          pushToast({
            title: t('crud.github.blockedTitle'),
            body: t('crud.github.blockedBody', { files: outcome.blockedFiles.join(', ') }),
          })
        } else {
          pushToast({
            title: t('crud.github.linkedTitle'),
            body: outcome.pushed ? t('crud.github.linkedPushed') : t('crud.github.linkedBody'),
          })
        }
      } catch (err) {
        pushToast({ title: t('crud.github.linkFailed'), body: String(err) })
      }
      return
    }
    const project = createProject({
      name: trimmed,
      mode,
      color,
      iconUrl: iconUrl.trim() || undefined,
      groupId,
      // Cloning dictates the project's folder — ignores the manually chosen path.
      defaultCwd: trimmedGithub ? undefined : defaultCwd.trim() || undefined,
      githubUrl: trimmedGithub || undefined,
      firstBootPending: Boolean(trimmedGithub),
    })
    reset()
    setActiveProject(project.id)

    if (trimmedGithub) {
      closeModal()
      pushToast({
        title: t('crud.cloningRepoTitle'),
        body: t('crud.cloningRepoBody', { url: trimmedGithub }),
        agent: 'claude',
      })
      try {
        // The chosen folder (if any) becomes the clone's parent; an empty
        // string lets the backend resolve the default. The folder name comes
        // from the repo URL.
        const clonedDir = await cloneGithubRepo(trimmedGithub, defaultCwd.trim())
        // Terminals of a cloned project open inside the clone.
        if (clonedDir) setProjectDefaultCwd(project.id, clonedDir)
        pushToast({
          title: t('crud.repoClonedTitle'),
          body: t('crud.repoClonedBody'),
          agent: 'claude',
        })
      } catch (err) {
        console.error('[NewProjectModal] failed cloning GitHub repo:', err)
        pushToast({
          title: t('crud.cloneErrorTitle'),
          body: String(err),
          agent: 'claude',
        })
      }
      return
    }

    if (mode === 'agentSandbox') {
      setActiveView('agentSandbox')
      closeModal()
      return
    }

    openModal('newTerminal', { projectId: project.id })
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        reset()
        closeModal()
      }}
      title={t('crud.newProjectTitle')}
      footer={
        <>
          <button type="button" className={controls.btn} onClick={closeModal}>
            {t('crud.cancel')}
          </button>
          <button
            type="button"
            className={`${controls.btn} ${controls.btnPrimary}`}
            disabled={!name.trim() || (mode === 'agentSandbox' && !defaultCwd.trim())}
            onClick={() => void submit()}
          >
            {mode === 'agentSandbox'
              ? t('crud.createAgentSandboxProject')
              : t('crud.createProjectAndOpenTerminal')}
          </button>
        </>
      }
    >
      <div className={quick.quick}>
        <span className={quick.quickCopy}>
          <strong>{t('crud.quickStartTitle')}</strong>
          <small>{t('crud.quickStartHint')}</small>
        </span>
        <button
          type="button"
          className={`${controls.btn} ${controls.btnPrimary}`}
          disabled={quickBusy}
          onClick={() => void quickStart()}
        >
          <FolderOpen size={14} aria-hidden="true" />
          {t('crud.quickStartAction')}
        </button>
      </div>
      <div className={quick.divider}>{t('crud.quickStartOr')}</div>

      <div className={controls.field}>
        <label className={controls.label}>{t('crud.nameLabel')}</label>
        <input
          className={controls.input}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void submit()}
          placeholder={t('crud.projectNamePlaceholder')}
        />
      </div>

      {AGENT_SANDBOX_ENABLED ? (
        <div className={controls.field}>
          <label className={controls.label}>{t('crud.projectModeLabel')}</label>
          <div
            className={controls.modeChoices}
            role="radiogroup"
            aria-label={t('crud.projectModeLabel')}
          >
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'standard'}
              className={`${controls.modeChoice} ${mode === 'standard' ? controls.modeChoiceActive : ''}`}
              onClick={() => setMode('standard')}
            >
              <Terminal size={16} aria-hidden="true" />
              <span className={controls.modeChoiceBody}>
                <strong>{t('crud.projectModeStandard')}</strong>
                <small>{t('crud.projectModeStandardHint')}</small>
              </span>
              <span className={controls.modeChoiceIndicator} aria-hidden="true" />
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'agentSandbox'}
              className={`${controls.modeChoice} ${mode === 'agentSandbox' ? controls.modeChoiceActive : ''}`}
              onClick={() => setMode('agentSandbox')}
            >
              <Network size={16} aria-hidden="true" />
              <span className={controls.modeChoiceBody}>
                <strong>{t('crud.projectModeSandbox')}</strong>
                <small>{t('crud.projectModeSandboxHint')}</small>
              </span>
              <span className={controls.modeChoiceIndicator} aria-hidden="true" />
            </button>
          </div>
          <span className={controls.hint}>{t('crud.projectModeSelectionHint')}</span>
        </div>
      ) : null}

      {groups.length > 0 ? (
        <div className={controls.field}>
          <label className={controls.label}>{t('crud.groupLabel')}</label>
          <Dropdown
            className={controls.input}
            value={groupId ?? ''}
            onChange={(value) => setGroupId(value || null)}
            ariaLabel={t('crud.groupLabel')}
            options={[
              { value: '', label: t('crud.noGroup') },
              ...groups.map((g) => ({ value: g.id, label: g.name })),
            ]}
          />
        </div>
      ) : null}

      <div className={controls.field}>
        <label className={controls.label}>{t('crud.projectPathLabel')}</label>
        <div className={controls.cwdRow}>
          <div className={controls.cwdInputWrap}>
            <Folder size={15} aria-hidden="true" />
            <input
              className={controls.input}
              value={defaultCwd}
              onChange={(event) => setDefaultCwd(event.target.value)}
              placeholder={t('crud.projectPathPlaceholder')}
              title={defaultCwd}
            />
          </div>
          <button type="button" className={controls.btn} onClick={() => void browse()}>
            {t('term.browse')}
          </button>
          <WslPathPicker onPick={pickDistroPath} />
        </div>
        <span className={controls.hint}>{t('crud.projectPathHint')}</span>
        {wslTarget ? (
          <span className={controls.wslHint}>
            {t('crud.wslHint', { distro: wslTarget.distro })}
          </span>
        ) : null}
        {detectedConfig ? (
          <div
            style={{
              marginTop: 8,
              padding: '8px 10px',
              borderRadius: 'var(--radius-sm)',
              border: '1px solid var(--accent)',
              background: 'var(--accent-faint)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              fontSize: 11,
            }}
          >
            <span>{t('crud.detectedConfigFound', { name: detectedConfig.name })}</span>
            <button type="button" className={controls.btn} onClick={restoreDetected}>
              {t('crud.detectedConfigRestore')}
            </button>
          </div>
        ) : null}
      </div>

      {mode === 'agentSandbox' ? null : (
        <GithubRepoField
          value={githubUrl}
          onChange={setGithubUrl}
          folder={defaultCwd}
          projectName={name}
          linkMode={linkMode}
          onLinkModeChange={setLinkMode}
          firstCommit={firstCommit}
          onFirstCommitChange={setFirstCommit}
          onFolderMatchChange={setFolderMatchesRepo}
        />
      )}

      <div className={controls.field}>
        <label className={controls.label}>{t('crud.colorLabel')}</label>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {GROUP_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => setColor(c)}
              aria-label={t('crud.colorSwatch', { color: c })}
              style={{
                width: 24,
                height: 24,
                borderRadius: '50%',
                background: c,
                border: color === c ? '2px solid var(--fg)' : '2px solid transparent',
                cursor: 'pointer',
              }}
            />
          ))}

          {color && !GROUP_COLORS.some((preset) => preset === color) && (
            <button
              type="button"
              onClick={() => setIsColorPopoverOpen(true)}
              title={color}
              aria-label={t('crud.colorSwatch', { color })}
              style={{
                width: 24,
                height: 24,
                borderRadius: '50%',
                background: color,
                border: '2px solid var(--fg)',
                boxShadow: '0 0 0 1px var(--bg)',
                cursor: 'pointer',
              }}
            />
          )}

          {/* Full Palette / More Colors button */}
          <button
            type="button"
            onClick={() => setIsColorPopoverOpen(true)}
            title={t('crud.moreColors')}
            aria-label={t('crud.moreColors')}
            style={{
              width: 24,
              height: 24,
              borderRadius: '50%',
              background: 'var(--panel-hover)',
              border: '1px solid var(--border-strong)',
              display: 'grid',
              placeItems: 'center',
              color: 'var(--fg-muted)',
              cursor: 'pointer',
            }}
          >
            <Palette size={13} />
          </button>
        </div>
      </div>

      <ImageInput
        label={t('crud.iconLabel')}
        value={iconUrl}
        onChange={setIconUrl}
        onEnter={submit}
        previewColor={color}
        hint={t('crud.projectIconHint')}
      />

      <ColorPalettePopover
        open={isColorPopoverOpen}
        onClose={() => setIsColorPopoverOpen(false)}
        onSelectColor={(selected) => setColor(selected)}
        selectedColor={color}
      />
    </Modal>
  )
}
