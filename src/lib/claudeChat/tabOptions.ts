/**
 * How a chat tab starts when nothing on screen starts it (the phone opening a chat through the
 * cloud relay). It mirrors `optionsFor` in ClaudeChatView, which the view keeps for its own start.
 */

import type { ChatAgent, ChatStartOptions } from '../../stores/claudeChatStore'
import { useProjectsStore } from '../../stores/projectsStore'
import type { SubTab, Terminal } from '../types'
import { modelFromArgs, permissionModeFromArgs } from './protocol'

export function chatOptionsForTab(
  projectId: string,
  terminal: Terminal,
  tab: SubTab,
): ChatStartOptions {
  const projects = useProjectsStore.getState()
  const agent = tab.type as ChatAgent
  const extraArgs = [...(tab.extraArgs ?? [])]
  // `--add-dir` is a Claude Code flag; the terminal pane adds the same for a handoff.
  if (tab.handoff && agent === 'claude') extraArgs.push('--add-dir', tab.handoff.contextDir)
  const hermesHost = projects.preferences.hermesSshHost?.trim() || undefined
  const hermesDir = projects.preferences.hermesRemoteDir?.trim() || undefined
  return {
    agent,
    remoteHost: agent === 'hermes' ? hermesHost : undefined,
    remoteCwd: agent === 'hermes' ? hermesDir : undefined,
    cwd: tab.cwd?.trim() || terminal.cwd?.trim() || '',
    sessionId: tab.sessionId,
    model: tab.chat?.model ?? modelFromArgs(tab.extraArgs) ?? undefined,
    permissionMode: tab.chat?.permissionMode ?? permissionModeFromArgs(tab.extraArgs) ?? undefined,
    effort: tab.chat?.effort,
    extraArgs,
    cousins: tab.cousins,
    chrome: tab.chrome,
    onSessionId: (id) =>
      useProjectsStore.getState().setSubTabSessionId(projectId, terminal.id, tab.id, id),
    onSettingsChange: (settings) =>
      useProjectsStore.getState().setSubTabChatSettings(projectId, terminal.id, tab.id, settings),
  }
}
