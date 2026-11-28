import { Folder } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'

import { useT } from '../../lib/i18n'
import { formatShortcut } from '../../lib/platform'
import { projectAcronym } from '../../lib/projectAcronym'
import { searchProjects } from '../../lib/projectSearch'
import type { Project } from '../../lib/types'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import controls from './controls.module.css'
import findStyles from './FindJumpModal.module.css'
import { Modal } from './Modal'
import styles from './ProjectSearchModal.module.css'

/**
 * Opens a project as a sidebar click does, and unfolds it (and its group) in the sidebar so its
 * chats show, as if the person had gone there by hand.
 */
export function openProjectFromSearch(project: Project): void {
  const store = useProjectsStore.getState()
  const group = store.groups.find((g) => g.projectIds.includes(project.id))
  if (group?.collapsed) store.toggleGroupCollapsed(group.id)
  if (project.collapsed) store.toggleProjectCollapsed(project.id)
  store.openProjectWorkspace(project.id)
  const ui = useUiStore.getState()
  ui.setLeftSidebarTab('projects')
  ui.setActiveView(project.mode === 'agentSandbox' ? 'agentSandbox' : 'workspace')
  ui.closeModal()
  requestAnimationFrame(() => {
    document
      .querySelector(`[data-project-row="${CSS.escape(project.id)}"]`)
      ?.scrollIntoView({ block: 'nearest' })
  })
}

/** ⌘K: find a project (repository) by name or acronym and open it. */
export function ProjectSearchModal() {
  const t = useT()
  const open = useUiStore((s) => s.openModal === 'projectSearch')
  const closeModal = useUiStore((s) => s.closeModal)
  const projects = useProjectsStore((s) => s.projects)
  const groups = useProjectsStore((s) => s.groups)
  const recent = useProjectsStore((s) => s.workspace.recentProjectIds)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const list = useRef<HTMLDivElement | null>(null)

  const hits = useMemo(
    () => (open ? searchProjects(projects, groups, query, recent) : []),
    [open, projects, groups, query, recent],
  )

  if (!open) return null

  const move = (delta: number) => {
    const next = Math.max(0, Math.min(hits.length - 1, cursor + delta))
    setCursor(next)
    list.current?.children[next]?.scrollIntoView({ block: 'nearest' })
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        setQuery('')
        closeModal()
      }}
      title={t('projectSearch.title')}
      width={520}
    >
      <input
        className={controls.input}
        value={query}
        autoFocus
        placeholder={t('projectSearch.placeholder')}
        onChange={(event) => {
          setQuery(event.target.value)
          setCursor(0)
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            move(1)
          } else if (event.key === 'ArrowUp') {
            event.preventDefault()
            move(-1)
          } else if (event.key === 'Enter' && hits[cursor]) {
            event.preventDefault()
            setQuery('')
            openProjectFromSearch(hits[cursor].project)
          }
        }}
      />
      <div className={styles.list} ref={list} role="listbox" aria-label={t('projectSearch.title')}>
        {hits.length === 0 ? (
          <p className={styles.empty}>{t('projectSearch.none')}</p>
        ) : (
          hits.map((hit, index) => (
            <button
              key={hit.project.id}
              type="button"
              role="option"
              aria-selected={index === cursor}
              className={styles.row}
              data-active={index === cursor}
              onMouseEnter={() => setCursor(index)}
              onClick={() => {
                setQuery('')
                openProjectFromSearch(hit.project)
              }}
            >
              {hit.project.iconUrl ? (
                <img className={styles.icon} src={hit.project.iconUrl} alt="" />
              ) : (
                <Folder size={15} className={styles.folder} />
              )}
              <span className={styles.name}>{hit.project.name}</span>
              <span className={styles.acronym}>{projectAcronym(hit.project)}</span>
              {hit.group ? <span className={findStyles.detail}>· {hit.group}</span> : null}
              <span className={styles.chats}>
                {t('projectSearch.chats', { count: hit.project.terminals.length })}
              </span>
            </button>
          ))
        )}
      </div>
      <p className={styles.footer}>
        {t('projectSearch.footer', { actions: formatShortcut('Ctrl+P') })}
      </p>
    </Modal>
  )
}
