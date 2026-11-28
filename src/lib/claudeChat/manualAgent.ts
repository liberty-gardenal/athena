/**
 * A person starting an agent by hand in the middle of a Claude chat: the lead gets a short,
 * unambiguous request to start exactly that agent (a Claude subagent on the chosen model, or a
 * cousin through its tool) with the person's instruction, and to report the result.
 */

export type ManualAgentModel = 'haiku' | 'sonnet' | 'opus' | 'fable'
export type ManualCousin = 'codex' | 'antigravity' | 'kimi'
export type ManualAgent =
  | { kind: 'claude'; model: ManualAgentModel }
  | { kind: 'cousin'; cousin: ManualCousin; mode: 'read' | 'write' }

const COUSIN_NAMES: Record<ManualCousin, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  kimi: 'Kimi',
}

/** A short label from the instruction, for the agent's description on the map. */
export function manualAgentTitle(instruction: string): string {
  const line = instruction.trim().split('\n')[0] ?? ''
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line
}

export function manualAgentMessage(agent: ManualAgent, instruction: string): string {
  const task = instruction.trim()
  const title = manualAgentTitle(task)
  if (agent.kind === 'claude') {
    return [
      `[Manual agent] Start exactly one subagent now with the Agent tool: subagent_type "general-purpose", model "${agent.model}", description "${title}", and the instruction below as its prompt.`,
      'Do not do the task yourself and do not change the model. When it ends, report its result in a few lines.',
      '',
      'Instruction:',
      task,
    ].join('\n')
  }
  const name = COUSIN_NAMES[agent.cousin]
  return [
    `[Manual agent] Hand the task below to the ${name} cousin now with the cousin_run tool: agent "${agent.cousin}", mode "${agent.mode}".`,
    'Pass the instruction as it is, do not do the task yourself, and report its result in a few lines when it ends.',
    '',
    'Instruction:',
    task,
  ].join('\n')
}
