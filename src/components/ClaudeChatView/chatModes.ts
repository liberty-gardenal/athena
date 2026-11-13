import { FileCheck2, Hand, ListChecks, type LucideIcon, ShieldOff, Zap } from 'lucide-react'

import type { MessageKey } from '../../lib/i18n'

export const MODE_ICONS = {
  default: Hand,
  acceptEdits: FileCheck2,
  plan: ListChecks,
  auto: Zap,
  bypassPermissions: ShieldOff,
} as const satisfies Record<string, LucideIcon>

export type ComposerMode = keyof typeof MODE_ICONS

export const MODE_LABELS: Record<ComposerMode, MessageKey> = {
  default: 'claudeChat.mode.default',
  acceptEdits: 'claudeChat.mode.acceptEdits',
  plan: 'claudeChat.mode.plan',
  auto: 'claudeChat.mode.auto',
  bypassPermissions: 'claudeChat.mode.bypassPermissions',
}

export const MODE_DESCRIPTIONS: Record<ComposerMode, MessageKey> = {
  default: 'claudeChat.modeDesc.default',
  acceptEdits: 'claudeChat.modeDesc.acceptEdits',
  plan: 'claudeChat.modeDesc.plan',
  auto: 'claudeChat.modeDesc.auto',
  bypassPermissions: 'claudeChat.modeDesc.bypassPermissions',
}

const EFFORT_LABELS: Record<string, MessageKey> = {
  low: 'claudeChat.effortLevel.low',
  medium: 'claudeChat.effortLevel.medium',
  high: 'claudeChat.effortLevel.high',
  xhigh: 'claudeChat.effortLevel.xhigh',
  max: 'claudeChat.effortLevel.max',
  ultra: 'claudeChat.effortLevel.ultra',
}

/** The permission modes an agent's chat offers. */
export function modesFor(agent: string, autoAvailable: boolean): ComposerMode[] {
  // Headless agy cannot ask for approval: it either plans or runs with approvals skipped.
  if (agent === 'antigravity') return ['bypassPermissions', 'plan']
  if (agent === 'grok') return ['bypassPermissions', 'acceptEdits', 'plan']
  // ACP agents ask through real permission prompts; their modes are their own.
  if (agent === 'kimi' || agent === 'hermes') return ['default']
  // Codex: asks before leaving its workspace sandbox, reads only, or runs unsandboxed.
  if (agent === 'codex') return ['default', 'plan', 'bypassPermissions']
  return [
    'default',
    'acceptEdits',
    'plan',
    ...(autoAvailable ? (['auto'] as const) : []),
    'bypassPermissions',
  ]
}

export function asMode(value: string): ComposerMode {
  return value in MODE_ICONS ? (value as ComposerMode) : 'default'
}

export function effortLabelKey(level: string): MessageKey | null {
  return EFFORT_LABELS[level] ?? null
}
