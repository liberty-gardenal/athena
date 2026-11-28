import { useDraggable } from '@dnd-kit/core'
import { ChevronRight, FileText, MoreHorizontal } from 'lucide-react'

import { useTerminalStatus } from '../../hooks/useSessionStatus'
import { useSidebarChatTitle } from '../../hooks/useSidebarChatTitle'
import { useT } from '../../lib/i18n'
import { sidebarTerminalDisplayName, terminalTag } from '../../lib/terminalFactory'
import { type AgentType, type Project, type Terminal } from '../../lib/types'
import { useProjectsStore } from '../../stores/projectsStore'
import { Favicon } from '../Favicon'
import { AgentIcon } from '../icons/AgentIcons'
import { StatusDot } from '../ui/StatusDot'
import styles from './NormalProjectSidebar.module.css'

export type NormalTerminalNodeProps = {
  project: Project
  terminal: Terminal
  selected: boolean
  focused?: boolean
  onClick: (event: React.MouseEvent) => void
  onDoubleClick: () => void
  onMenu: (e: React.MouseEvent) => void
  /** A Claude chat with cousins in its wing: the toggle that folds them. */
  wing?: { open: boolean; count: number; onToggle: () => void }
  /** A cousin drawn inside a Claude chat's wing. */
  nested?: boolean
}

export function NormalTerminalNode({
  project,
  terminal,
  selected,
  focused,
  onClick,
  onDoubleClick,
  onMenu,
  wing,
  nested,
}: NormalTerminalNodeProps) {
  const t = useT()
  const terminalTheme = useProjectsStore(
    (s) => s.preferences.terminalTheme ?? s.preferences.uiTheme,
  )
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `term:${project.id}:${terminal.id}`,
  })

  const activeTab = terminal.tabs.find((tab) => tab.id === terminal.activeTabId) ?? terminal.tabs[0]
  const chatTitle = useSidebarChatTitle(activeTab)
  const displayName = sidebarTerminalDisplayName(
    terminal,
    chatTitle,
    terminalTag(project, terminal),
  )
  const rowTitle =
    chatTitle && chatTitle !== displayName ? `${displayName} · ${chatTitle}` : displayName
  const uniqueTypes = Array.from(new Set(terminal.tabs.map((tab) => tab.type))) as AgentType[]
  const orderedTypes =
    activeTab && uniqueTypes.length > 1
      ? [activeTab.type, ...uniqueTypes.filter((type) => type !== activeTab.type)]
      : uniqueTypes
  const status = useTerminalStatus(terminal)
  const isWorking = status === 'running' || status === 'waiting'

  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      className={`${styles.terminalRow} ${focused ? styles.terminalFocused : ''} ${
        !selected ? styles.terminalHidden : ''
      } ${nested ? styles.terminalNested : ''} ${terminal.disabled ? styles.terminalDisabled : ''} ${isWorking ? styles.terminalWorking : ''} ${isDragging ? styles.dragging : ''}`}
      onClick={(event) => onClick(event)}
      onDoubleClick={(event) => {
        event.stopPropagation()
        onDoubleClick()
      }}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onMenu(e)
      }}
      title={terminal.url || terminal.filePath || rowTitle}
    >
      <span className={styles.agentStack}>
        {terminal.kind === 'web' ? (
          <span className={styles.agentIcon}>
            <Favicon url={terminal.url ?? ''} size={14} />
          </span>
        ) : terminal.kind && terminal.kind !== 'terminal' ? (
          <span className={styles.agentIcon}>
            <FileText size={14} />
          </span>
        ) : (
          orderedTypes.map((type, i) => (
            <span
              key={type}
              className={styles.agentIcon}
              style={{ marginLeft: i === 0 ? 0 : 2, zIndex: orderedTypes.length - i }}
            >
              <AgentIcon type={type} size={14} theme={terminalTheme} />
            </span>
          ))
        )}
      </span>
      <span className={styles.terminalName}>{displayName}</span>
      {wing ? (
        <button
          type="button"
          className={styles.wingToggle}
          data-open={wing.open}
          aria-expanded={wing.open}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            wing.onToggle()
          }}
          onDoubleClick={(event) => event.stopPropagation()}
          title={t('ui.sidebar.cousinWing', { count: wing.count })}
          aria-label={t('ui.sidebar.cousinWing', { count: wing.count })}
        >
          {wing.count}
          <ChevronRight size={12} className={styles.wingChevron} />
        </button>
      ) : null}
      {terminal.tabs.length > 1 ? (
        <span className={styles.tabCount}>{terminal.tabs.length}</span>
      ) : null}
      <span className={`${styles.rowEndSlot} ${status ? styles.rowEndSlotActive : ''}`}>
        {status ? <StatusDot status={status} className={styles.rowStatusIndicator} /> : null}
        <button
          type="button"
          className={`${styles.rowHoverBtn} ${styles.rowEndAction}`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            onMenu(event)
          }}
          title={t('ui.terminal.moreActions')}
          aria-label={t('ui.terminal.moreActions')}
        >
          <MoreHorizontal size={13} />
        </button>
      </span>
    </div>
  )
}
