import { useDraggable, useDroppable } from '@dnd-kit/core'
import { ChevronDown, Folder, MoreHorizontal, Network, Pause, Plus } from 'lucide-react'
import { type ReactNode, useMemo, useState } from 'react'

import { useProjectStatus } from '../../hooks/useSessionStatus'
import { cousinWings } from '../../lib/cousinLink'
import { useT } from '../../lib/i18n'
import { type SidebarDropEdge } from '../../lib/sidebarDrag'
import { type Project, type Terminal } from '../../lib/types'
import { useUiStore } from '../../stores/uiStore'
import { Collapse } from '../ui/Collapse'
import { StatusDot } from '../ui/StatusDot'
import styles from './NormalProjectSidebar.module.css'
import { NormalTerminalNode } from './NormalTerminalNode'
import { ProjectGrids } from './ProjectGrids'
import { RunControl } from './RunControl'

/** Wings left open, kept across remounts of the sidebar. */
const openWings = new Set<string>()

export type WingToggle = { open: boolean; count: number; onToggle: () => void }

/** A Claude chat's pane with the cousins in its wing, folded under it like a folder. */
function TerminalWing({
  id,
  host,
  children,
}: {
  id: string
  host: (wing: WingToggle) => ReactNode
  children: ReactNode[]
}) {
  const [open, setOpen] = useState(() => openWings.has(id))
  const onToggle = () => {
    if (open) openWings.delete(id)
    else openWings.add(id)
    setOpen(!open)
  }
  return (
    <>
      {host({ open, count: children.length, onToggle })}
      <Collapse open={open}>
        <div className={styles.wing}>{children}</div>
      </Collapse>
    </>
  )
}

export type NormalProjectNodeProps = {
  project: Project
  isActive: boolean
  openPanes: Set<string> | undefined
  onActivate: () => void
  onToggleCollapsed: () => void
  onTerminalClick: (t: Terminal, event: React.MouseEvent) => void
  onTerminalDoubleClick: (t: Terminal) => void
  onProjectMenu: (e: React.MouseEvent) => void
  onTerminalMenu: (t: Terminal, e: React.MouseEvent) => void
  onAddTerminal: () => void
  onQuickOpen: () => void
  onToggleDisabled: () => void
  dropEdge: SidebarDropEdge | null
}

export function NormalProjectNode({
  project,
  isActive,
  openPanes,
  onActivate,
  onToggleCollapsed,
  onTerminalClick,
  onTerminalDoubleClick,
  onProjectMenu,
  onTerminalMenu,
  onAddTerminal,
  dropEdge,
}: NormalProjectNodeProps) {
  const t = useT()
  const { setNodeRef: dropRef } = useDroppable({ id: `proj:${project.id}` })
  const draggable = useDraggable({ id: `proj:${project.id}` })
  const isDragging = draggable.isDragging
  const setRowRefs = (node: HTMLDivElement | null) => {
    dropRef(node)
    draggable.setNodeRef(node)
  }
  const dropClass =
    dropEdge === 'before'
      ? styles.dropBefore
      : dropEdge === 'after'
        ? styles.dropAfter
        : dropEdge === 'inside'
          ? styles.dropInside
          : ''

  const visibleTerminals = project.terminals.filter((term) => !term.gsdSyncViewer)
  const isEmpty = visibleTerminals.length === 0

  const allDisabled = visibleTerminals.length > 0 && visibleTerminals.every((term) => term.disabled)
  const status = useProjectStatus(visibleTerminals)
  const { wings, nested } = useMemo(() => cousinWings(project), [project])
  const focusedTerminalId = useUiStore((s) =>
    s.activeTerminal?.projectId === project.id ? s.activeTerminal?.terminalId : undefined,
  )

  return (
    <div className={`${styles.projectNode} ${allDisabled ? styles.projectDisabled : ''}`}>
      <div
        ref={setRowRefs}
        data-project-row={project.id}
        className={`${styles.projectRow} ${isActive ? styles.projectRowActive : ''} ${
          isDragging ? styles.dragSource : ''
        } ${dropClass}`}
        onClick={onActivate}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          onProjectMenu(e)
        }}
        {...draggable.attributes}
        {...draggable.listeners}
      >
        <span className={styles.projectLead}>
          {project.iconUrl ? (
            <img src={project.iconUrl} alt="" className={styles.projectIcon} />
          ) : (
            <Folder
              size={16}
              className={styles.projectFolderIcon}
              style={project.color ? { color: project.color } : undefined}
            />
          )}
        </span>
        <span className={styles.projectName} title={project.name}>
          {project.name}
        </span>
        {project.mode === 'agentSandbox' ? (
          <Network size={12} className={styles.agentProjectIcon} />
        ) : null}
        {allDisabled ? <Pause size={11} className={styles.projectPauseIcon} /> : null}
        {project.mode !== 'agentSandbox' ? (
          <RunControl project={project} hoverClassName={styles.rowHoverBtn} />
        ) : null}
        <button
          type="button"
          className={`${styles.rowHoverBtn} ${isEmpty ? styles.rowHoverBtnVisible : ''}`}
          onClick={(e) => {
            e.stopPropagation()
            onAddTerminal()
          }}
          title={t('ui.sidebar.newTerminal')}
          aria-label={t('ui.sidebar.newTerminal')}
        >
          <Plus size={15} />
        </button>
        <span className={`${styles.rowEndSlot} ${status ? styles.rowEndSlotActive : ''}`}>
          {status ? <StatusDot status={status} className={styles.rowStatusIndicator} /> : null}
          <button
            type="button"
            className={`${styles.rowHoverBtn} ${styles.rowEndAction}`}
            onClick={(e) => {
              e.stopPropagation()
              onProjectMenu(e)
            }}
            title={t('ui.sidebar.moreActions')}
            aria-label={t('ui.sidebar.moreActions')}
          >
            <MoreHorizontal size={14} />
          </button>
        </span>
        {!isEmpty || project.mode !== 'agentSandbox' ? (
          <button
            type="button"
            className={styles.rowChevronBtn}
            onClick={(e) => {
              e.stopPropagation()
              onToggleCollapsed()
            }}
            aria-label={project.collapsed ? t('ui.sidebar.expand') : t('ui.sidebar.collapse')}
            aria-expanded={!project.collapsed}
          >
            <ChevronDown
              size={15}
              className={`${styles.disclosureChevron} ${project.collapsed ? styles.disclosureClosed : ''}`}
            />
          </button>
        ) : null}
      </div>

      <Collapse open={!project.collapsed}>
        <ProjectGrids project={project} isActive={isActive}>
          {(term) => {
            if (nested.has(term.id)) return null
            const node = (terminal: Terminal, extra: { wing?: WingToggle; nested?: boolean }) => (
              <NormalTerminalNode
                key={terminal.id}
                project={project}
                terminal={terminal}
                selected={openPanes?.has(terminal.id) ?? false}
                focused={focusedTerminalId === terminal.id}
                onClick={(event) => onTerminalClick(terminal, event)}
                onDoubleClick={() => onTerminalDoubleClick(terminal)}
                onMenu={(e) => onTerminalMenu(terminal, e)}
                {...extra}
              />
            )
            const cousins = wings.get(term.id)
            if (!cousins) return node(term, {})
            return (
              <TerminalWing key={term.id} id={term.id} host={(wing) => node(term, { wing })}>
                {cousins.map((cousin) => node(cousin, { nested: true }))}
              </TerminalWing>
            )
          }}
        </ProjectGrids>
      </Collapse>
    </div>
  )
}
