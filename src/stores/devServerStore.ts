import type { UnlistenFn } from '@tauri-apps/api/event'
import { create } from 'zustand'

import { findLocalUrl, pickRunScript, runScriptCommand } from '../lib/devServer'
import { getLocale, translate } from '../lib/i18n'
import { getProjectDefaultCwd } from '../lib/terminalFactory'
import {
  listenPtyActivity,
  listenPtyExit,
  listRunScripts,
  openInBrowser,
  writePty,
} from '../lib/tauri'
import { useProjectsStore } from './projectsStore'
import { useUiStore } from './uiStore'

export type DevServerStatus = 'starting' | 'running' | 'stopped'

export type DevServer = {
  terminalId: string
  ptyId: string | null
  script: string
  command: string
  status: DevServerStatus
  url: string | null
  /** Browser pane showing `url`, once opened. */
  previewId: string | null
}

type DevServerState = {
  /** Keyed by project id; kept in memory only, so a restart never re-runs a server by itself. */
  servers: Record<string, DevServer>
  start: (projectId: string, script?: string) => Promise<void>
  stop: (projectId: string) => Promise<void>
  openPreview: (projectId: string) => void
  showTerminal: (projectId: string) => void
}

/** Output kept for the address scan; banners print it within the first lines. */
const SCAN_LIMIT = 16_000
/** The shell gets this long to print its prompt before the command is typed anyway. */
const SHELL_READY_MS = 1_500

const watchers = new Map<string, () => void>()

function t(key: Parameters<typeof translate>[1], params?: Record<string, string>): string {
  return translate(getLocale(), key, params)
}

function projectName(projectId: string): string {
  return useProjectsStore.getState().projects.find((p) => p.id === projectId)?.name ?? ''
}

function toast(title: string, body = ''): void {
  useUiStore.getState().pushToast({ title, body })
}

function terminalPty(projectId: string, terminalId: string): string | null | undefined {
  const project = useProjectsStore.getState().projects.find((p) => p.id === projectId)
  const terminal = project?.terminals.find((term) => term.id === terminalId)
  if (!terminal) return undefined
  return terminal.tabs[0]?.ptyId ?? null
}

function focusPane(projectId: string, paneId: string): void {
  useProjectsStore.getState().focusWorkspaceTerminal(projectId, paneId)
  const ui = useUiStore.getState()
  ui.setActiveTerminal(projectId, paneId)
  ui.setActiveView('workspace')
}

export const useDevServerStore = create<DevServerState>((set, get) => {
  const patch = (projectId: string, changes: Partial<DevServer>) => {
    const current = get().servers[projectId]
    if (current) set({ servers: { ...get().servers, [projectId]: { ...current, ...changes } } })
  }

  const unwatch = (projectId: string) => {
    watchers.get(projectId)?.()
    watchers.delete(projectId)
  }

  /** Types the command once the PTY exists, then waits for the address the server prints. */
  const watch = (projectId: string, server: DevServer) => {
    unwatch(projectId)
    const offs: (UnlistenFn | (() => void))[] = []
    let disposed = false
    let output = ''
    let typed = false
    let attached = false
    const dispose = () => {
      disposed = true
      for (const off of offs) off()
    }
    watchers.set(projectId, dispose)

    const typeCommand = (ptyId: string) => {
      if (typed || disposed) return
      typed = true
      void writePty(ptyId, `${server.command}\r`)
    }

    const attach = async (ptyId: string) => {
      patch(projectId, { ptyId })
      const offActivity = await listenPtyActivity(ptyId, (chunk) => {
        if (!typed) {
          typeCommand(ptyId)
          return
        }
        if (get().servers[projectId]?.status !== 'starting') return
        output = (output + chunk).slice(-SCAN_LIMIT)
        const url = findLocalUrl(output)
        if (!url) return
        patch(projectId, { status: 'running', url })
        get().openPreview(projectId)
        useUiStore.getState().pushToast({
          title: t('devServer.listening', { url }),
          body: projectName(projectId),
          actions: [
            { label: t('devServer.openPreviewAction'), run: () => get().openPreview(projectId) },
          ],
        })
      })
      const offExit = await listenPtyExit(ptyId, () => {
        patch(projectId, { status: 'stopped', ptyId: null })
        unwatch(projectId)
      })
      if (disposed) {
        offActivity()
        offExit()
        return
      }
      offs.push(offActivity, offExit)
      const timer = window.setTimeout(() => typeCommand(ptyId), SHELL_READY_MS)
      offs.push(() => window.clearTimeout(timer))
    }

    const check = () => {
      const ptyId = terminalPty(projectId, server.terminalId)
      if (ptyId === undefined) {
        // The terminal was closed from the workspace.
        patch(projectId, { status: 'stopped', ptyId: null })
        unwatch(projectId)
        return true
      }
      if (!ptyId || attached) return false
      attached = true
      void attach(ptyId)
      return true
    }
    if (!check()) {
      const off = useProjectsStore.subscribe(() => {
        if (check()) off()
      })
      offs.push(off)
    }
  }

  return {
    servers: {},

    start: async (projectId, scriptName) => {
      const projects = useProjectsStore.getState().projects
      const project = projects.find((p) => p.id === projectId)
      const cwd = getProjectDefaultCwd(project, projects)
      if (!project || !cwd) {
        toast(t('devServer.noFolder'))
        return
      }
      let listed
      try {
        listed = await listRunScripts(cwd)
      } catch (error) {
        toast(t('devServer.noScript'), String(error))
        return
      }
      const script = pickRunScript(listed.scripts, scriptName ?? project.runScript)
      if (!script) {
        toast(t('devServer.noScript'), t('devServer.noScriptHint'))
        return
      }
      if (scriptName) useProjectsStore.getState().setProjectRunScript(projectId, scriptName)
      const command = runScriptCommand(listed.manager, script.name)

      // Reuse the run terminal while it is still open, so its log stays in one place.
      const previous = get().servers[projectId]
      const reusablePty = previous && terminalPty(projectId, previous.terminalId)
      if (previous && reusablePty) {
        const server: DevServer = {
          ...previous,
          script: script.name,
          command,
          status: 'starting',
          url: null,
        }
        set({ servers: { ...get().servers, [projectId]: server } })
        watch(projectId, server)
        return
      }

      const terminal = useProjectsStore.getState().createTerminal(projectId, {
        name: `▶ ${script.name}`,
        cwd,
        firstTab: { type: 'shell', cwd },
        ephemeralUtility: true,
      })
      const server: DevServer = {
        terminalId: terminal.id,
        ptyId: null,
        script: script.name,
        command,
        status: 'starting',
        url: null,
        previewId: previous?.previewId ?? null,
      }
      set({ servers: { ...get().servers, [projectId]: server } })
      // The shell spawns when its pane mounts, so the project's workspace has to be on screen.
      focusPane(projectId, terminal.id)
      toast(t('devServer.started', { command }), project.name)
      watch(projectId, server)
    },

    stop: async (projectId) => {
      const server = get().servers[projectId]
      if (!server) return
      unwatch(projectId)
      const ptyId = server.ptyId ?? terminalPty(projectId, server.terminalId)
      // Ctrl+C ends the server and keeps the shell, so its log stays readable.
      if (ptyId) await writePty(ptyId, '\x03').catch(() => undefined)
      patch(projectId, { status: 'stopped' })
    },

    openPreview: (projectId) => {
      const server = get().servers[projectId]
      if (!server?.url) return
      const { preferences, projects, createWebPane } = useProjectsStore.getState()
      if (!preferences.enabledFeatures.browser) {
        void openInBrowser(server.url)
        return
      }
      const project = projects.find((p) => p.id === projectId)
      // A server that came back on another port gets a fresh pane.
      const existing = project?.terminals.find(
        (term) => term.id === server.previewId && term.url === server.url,
      )
      if (existing) {
        focusPane(projectId, existing.id)
        return
      }
      const pane = createWebPane(projectId, {
        url: server.url,
        name: t('devServer.previewName', { host: new URL(server.url).host }),
      })
      patch(projectId, { previewId: pane.id })
      focusPane(projectId, pane.id)
    },

    showTerminal: (projectId) => {
      const server = get().servers[projectId]
      if (server && terminalPty(projectId, server.terminalId) !== undefined) {
        focusPane(projectId, server.terminalId)
      }
    },
  }
})
