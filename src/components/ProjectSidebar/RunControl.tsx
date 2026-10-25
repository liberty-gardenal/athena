import { Check, Globe2, Loader2, Play, Square, TerminalSquare } from 'lucide-react'
import { useState } from 'react'

import { useT } from '../../lib/i18n'
import { listRunScripts } from '../../lib/tauri'
import { getProjectDefaultCwd } from '../../lib/terminalFactory'
import type { Project } from '../../lib/types'
import { useDevServerStore } from '../../stores/devServerStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { ContextMenu, type MenuItem } from './ContextMenu'
import styles from './RunControl.module.css'

/**
 * Run button on a sidebar project row: starts the project's dev server in a terminal and opens
 * the address it prints in a browser pane. Right-click picks which `package.json` script runs.
 */
export function RunControl({
  project,
  hoverClassName,
}: {
  project: Project
  /** The row's hover-only button class, so the idle button follows the row's hover rules. */
  hoverClassName: string
}) {
  const t = useT()
  const server = useDevServerStore((s) => s.servers[project.id])
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  const { start, stop, openPreview, showTerminal } = useDevServerStore.getState()
  const status = server?.status ?? 'stopped'

  const openScripts = async (event: React.MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    const { x, y } = { x: event.clientX, y: event.clientY }
    const projects = useProjectsStore.getState().projects
    const cwd = getProjectDefaultCwd(project, projects)
    const listed = cwd ? await listRunScripts(cwd).catch(() => null) : null
    const items: MenuItem[] = listed?.scripts.length
      ? listed.scripts.map((script) => ({
          kind: 'item' as const,
          label: `${script.name}  ·  ${script.command}`,
          icon: script.name === project.runScript ? <Check size={13} /> : <Play size={13} />,
          onClick: () => void start(project.id, script.name),
        }))
      : [{ kind: 'item', label: t('devServer.noScript'), onClick: () => undefined }]
    if (server && status !== 'stopped') {
      items.push(
        { kind: 'separator' },
        {
          kind: 'item',
          label: t('devServer.showTerminal'),
          icon: <TerminalSquare size={13} />,
          onClick: () => showTerminal(project.id),
        },
      )
    }
    setMenu({ x, y, items })
  }

  const click = (event: React.MouseEvent, action: () => void) => {
    event.stopPropagation()
    action()
  }

  return (
    <>
      {status === 'stopped' ? (
        <button
          type="button"
          className={hoverClassName}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => click(event, () => void start(project.id))}
          onContextMenu={(event) => void openScripts(event)}
          title={t('devServer.run')}
          aria-label={t('devServer.run')}
        >
          <Play size={13} />
        </button>
      ) : (
        <span
          className={styles.live}
          onPointerDown={(event) => event.stopPropagation()}
          onContextMenu={(event) => void openScripts(event)}
        >
          {status === 'starting' ? (
            <button
              type="button"
              className={styles.btn}
              data-tone="starting"
              onClick={(event) => click(event, () => showTerminal(project.id))}
              title={t('devServer.starting', { script: server?.script ?? '' })}
              aria-label={t('devServer.starting', { script: server?.script ?? '' })}
            >
              <Loader2 size={13} className={styles.spin} />
            </button>
          ) : (
            <button
              type="button"
              className={styles.btn}
              data-tone="running"
              onClick={(event) => click(event, () => openPreview(project.id))}
              title={t('devServer.openPreview', { url: server?.url ?? '' })}
              aria-label={t('devServer.openPreview', { url: server?.url ?? '' })}
            >
              <Globe2 size={13} />
              <span className={styles.dot} aria-hidden />
            </button>
          )}
          <button
            type="button"
            className={styles.btn}
            onClick={(event) => click(event, () => void stop(project.id))}
            title={t('devServer.stop')}
            aria-label={t('devServer.stop')}
          >
            <Square size={11} />
          </button>
        </span>
      )}
      {menu ? (
        <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />
      ) : null}
    </>
  )
}
