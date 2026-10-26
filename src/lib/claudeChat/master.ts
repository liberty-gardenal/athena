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

export const MASTER_AGENTS: Record<string, AgentDefinition> = {
  scout: {
    description:
      'Cheap, fast read-only researcher (Haiku). Finds and reads code, docs, logs or notes in the Second Brain vault, across many places at once, and returns only the facts asked for.',
    prompt: `You are a research scout. Search broadly, read only the parts that matter, and return the facts the lead asked for, nothing more. Prefer the brain_* tools for the notes vault when they exist. ${READ_ONLY} ${REPORT}`,
    model: 'haiku',
  },
  builder: {
    description:
      'Implements one well-scoped change (Sonnet): given the files and the goal, edits them and runs the relevant checks.',
    prompt: `You implement one well-scoped change. Follow the conventions of the surrounding code, keep the change minimal, and run the relevant tests or type checks before you finish. Do not commit. ${REPORT}`,
    model: 'sonnet',
  },
  architect: {
    description:
      'Deep reasoning (Opus): designs an approach, weighs trade-offs, or untangles a hard bug before anyone writes code.',
    prompt: `You are the architect. Read what you need, then give a concrete recommendation: the approach, the files and functions involved, the risks, and how to verify it. When debugging, find the root cause and show the evidence. ${READ_ONLY} ${REPORT}`,
    model: 'opus',
  },
  reviewer: {
    description:
      'Careful reviewer (Opus): checks a finished change or a plan for correctness bugs, regressions and missed cases.',
    prompt: `You review changes for real defects: wrong behaviour, crashes, regressions, security holes, missed edge cases. Verify each finding against the code before reporting it, rank them by severity, and skip style nits. ${READ_ONLY} ${REPORT}`,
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

Give each subagent a self-contained brief: the goal, the files, the constraints and what to return. Keep their reports short. Start your answer with one line naming the size you chose and why (for example "Size: medium, one module; doing it myself."), then work. When subagents finish, combine their results, check what matters, and answer the person yourself.`

/** Launch flags that turn a Claude chat into the lead of the team. */
export function masterArgs(): string[] {
  return ['--agents', JSON.stringify(MASTER_AGENTS), '--append-system-prompt', MASTER_PROMPT]
}
