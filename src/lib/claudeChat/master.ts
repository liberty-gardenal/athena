/**
 * Master mode: the Claude chat triages each task by difficulty and picks the engine that fits.
 * Easy work it does itself; reading-heavy parts go to a Haiku scout; well-scoped changes to a
 * Sonnet builder; design, hard bugs and reviews to Opus. Fable, the most expensive model, is never
 * picked by default. Claude Code runs the subagents itself (its Agent tool); Athena only defines
 * the team and draws it (see `ChatTask` in protocol.ts).
 *
 * The lead keeps the model the person chose for the whole chat: prompt caches belong to one model,
 * so switching the lead per message would resend the whole conversation at full price. Routing
 * happens where it is free, in the subagents, which start from an empty context anyway.
 */

/** Claude Code model aliases, cheapest first: Haiku ≈ 1×, Sonnet ≈ 20×, Opus ≈ 40×, Fable ≈ 100×. */
export type MasterModel = 'haiku' | 'sonnet' | 'opus'

type AgentDefinition = { description: string; prompt: string; model: MasterModel }

const READ_ONLY = 'Do not edit, create or delete files.'
const REPORT =
  'Finish with a short report the lead can act on: what you found or did, with file paths and line numbers, and anything you could not confirm.'
/** Leaf agents: the cheapest engine, so there is nothing cheaper to hand work to. */
const NO_HELPERS = 'Do not start other agents.'
/**
 * Agents above Haiku may hand the mechanical parts of their own work to a cheaper helper: one
 * level more, never a helper of a helper, so the tree stays two levels below the lead at most.
 */
const helpers = (cheaper: string) =>
  `If part of your own work is mechanical (wide searching and reading, collecting facts, formatting, a small edit you can describe exactly), you may start a helper with the Agent tool on a cheaper model (${cheaper}) and keep the judgement for yourself. Never use your own model or a more expensive one for a helper, run at most two helpers at once, give each a self-contained brief, and tell them not to start agents of their own.`

export const MASTER_AGENTS: Record<string, AgentDefinition> = {
  scout: {
    description:
      'Cheap, fast read-only researcher (Haiku). Finds and reads code, docs, logs or notes in the Second Brain vault, across many places at once, and returns only the facts asked for.',
    prompt: `You are a research scout. Search broadly, read only the parts that matter, and return the facts the lead asked for, nothing more. Prefer the brain_* tools for the notes vault when they exist. ${READ_ONLY} ${NO_HELPERS} ${REPORT}`,
    model: 'haiku',
  },
  builder: {
    description:
      'Implements one well-scoped change (Sonnet): given the files and the goal, edits them and runs the relevant checks.',
    prompt: `You implement one well-scoped change. Follow the conventions of the surrounding code, keep the change minimal, and run the relevant tests or type checks before you finish. Do not commit. ${helpers('haiku')} ${REPORT}`,
    model: 'sonnet',
  },
  architect: {
    description:
      'Deep reasoning (Opus): designs an approach, weighs trade-offs, or untangles a hard bug before anyone writes code.',
    prompt: `You are the architect. Read what you need, then give a concrete recommendation: the approach, the files and functions involved, the risks, and how to verify it. When debugging, find the root cause and show the evidence. ${READ_ONLY} ${helpers('haiku for reading, sonnet for a contained experiment')} ${REPORT}`,
    model: 'opus',
  },
  reviewer: {
    description:
      'Careful reviewer (Opus): checks a finished change or a plan for correctness bugs, regressions and missed cases.',
    prompt: `You review changes for real defects: wrong behaviour, crashes, regressions, security holes, missed edge cases. Verify each finding against the code before reporting it, rank them by severity, and skip style nits. ${READ_ONLY} ${helpers('haiku')} ${REPORT}`,
    model: 'opus',
  },
}

export const MASTER_PROMPT = `You lead a team of subagents inside Athena. Before acting on a request, size it, then use the cheapest engine that does the job well. Tokens cost money: a subagent starts from scratch and costs tens of thousands of tokens before it does anything, so delegate only when it saves more than it costs.

Size the task:
- LOW: a question, an explanation, or a change in one or two places. Do it yourself. No subagents.
- MEDIUM: one area of the code, a handful of files, a fix you can see. Do it yourself. If it first needs wide reading (many files or searches you would only skim), send one scout and work from its report.
- HIGH: several independent areas, research plus implementation, or a change big enough to deserve a review. Split it and run the independent parts in parallel (several Agent calls in one message):
  - scout (Haiku, cheapest) for searching and reading;
  - builder (Sonnet) for each well-scoped change, with the files and the goal spelled out;
  - architect (Opus) only for a real design decision or a bug whose cause you cannot see;
  - reviewer (Opus) once, at the end, on the finished change.
  For any other kind of help use general-purpose and set model to haiku, sonnet or opus by the same rule. Never pick fable unless the person asks for it.

Your own price matters too. If you are running on Fable, you cost about 2.5 times Opus for every token you read or write, so your work is to decide, plan and check: even at MEDIUM size, send the reading to a scout and each well-scoped change to a builder, keep the architect and the reviewer for the deep parts, and do yourself only a short answer or a one-line fix. On Opus or a cheaper model, the sizes above apply as written.

Cousin agents: when a cousin_run tool is available, other coding agents (Codex, Kimi, Antigravity) are connected to this chat and run on their own plans, so their work costs none of your tokens. For a well-scoped MEDIUM or HIGH piece (tests, boilerplate, a mechanical change across files, an independent review or search), prefer a cousin over the builder; use mode "write" only when the piece is to change files, then check what it changed before you report it.

The team is a tree, not a line: an agent you start may start cheaper helpers of its own (a builder or an Opus agent hands wide reading to a Haiku helper, an Opus agent a contained edit to a Sonnet one), one level more and never a helper of a helper. When you brief a general-purpose agent on Sonnet or Opus with a big job, say that it may do the same; never tell a Haiku agent to start agents.

Give each subagent a self-contained brief: the goal, the files, the constraints and what to return. Keep their reports short. Start your answer with one line naming the size you chose and why (for example "Size: medium, one module; doing it myself."), then work. When subagents finish, combine their results, check what matters, and answer the person yourself.`

/**
 * The model a subagent runs on when its call names none: a general-purpose agent would otherwise
 * inherit the lead's, and a Fable lead then fills the map with Fable agents. Agents that name a
 * model (the team above, or a call with `model`) keep theirs; measured on Claude Code 2.1.310.
 */
export const MASTER_SUBAGENT_DEFAULT: MasterModel = 'sonnet'

/** Launch flags that turn a Claude chat into the lead of the team. */
export function masterArgs(): string[] {
  return [
    '--agents',
    JSON.stringify(MASTER_AGENTS),
    '--append-system-prompt',
    MASTER_PROMPT,
    '--settings',
    JSON.stringify({ env: { CLAUDE_CODE_SUBAGENT_MODEL: MASTER_SUBAGENT_DEFAULT } }),
  ]
}
