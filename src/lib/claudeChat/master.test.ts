import { describe, expect, it } from 'vitest'

import { MASTER_AGENTS, MASTER_PROMPT, MASTER_SUBAGENT_DEFAULT, masterArgs } from './master'

describe('master mode', () => {
  it('hands Claude a team on the cheapest model that fits each role', () => {
    const args = masterArgs()
    expect(args[0]).toBe('--agents')
    const team = JSON.parse(args[1]) as typeof MASTER_AGENTS
    expect(Object.keys(team)).toEqual(['scout', 'builder', 'architect', 'reviewer'])
    expect(team.scout.model).toBe('haiku')
    expect(team.builder.model).toBe('sonnet')
    expect(team.architect.model).toBe('opus')
    expect(team.reviewer.model).toBe('opus')
    // Fable is the most expensive model; the team never uses it on its own.
    expect(Object.values(team).some((agent) => agent.model === ('fable' as string))).toBe(false)
    expect(args.slice(2, 4)).toEqual(['--append-system-prompt', MASTER_PROMPT])
  })

  it('keeps unnamed subagents off the lead model, so a Fable lead does not spawn Fable agents', () => {
    const args = masterArgs()
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]) as {
      env: Record<string, string>
    }
    expect(MASTER_SUBAGENT_DEFAULT).toBe('sonnet')
    expect(settings.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('sonnet')
    expect(MASTER_PROMPT).toMatch(/If you are running on Fable/)
    expect(MASTER_PROMPT).toMatch(/cousin_run/)
  })

  it('tells the lead to size the task and keep small work to itself', () => {
    for (const level of ['LOW', 'MEDIUM', 'HIGH']) expect(MASTER_PROMPT).toContain(level)
    expect(MASTER_PROMPT).toMatch(/No subagents/)
    expect(MASTER_PROMPT).toMatch(/Never pick fable/)
    expect(MASTER_PROMPT).toMatch(/in parallel/)
  })

  it('lets agents above Haiku start cheaper helpers, one level more at most', () => {
    expect(MASTER_AGENTS.scout.prompt).toMatch(/Do not start other agents/)
    for (const name of ['builder', 'architect', 'reviewer']) {
      expect(MASTER_AGENTS[name].prompt).toMatch(
        /start a helper with the Agent tool on a cheaper model/,
      )
      expect(MASTER_AGENTS[name].prompt).toMatch(/not to start agents of their own/)
    }
    expect(MASTER_AGENTS.builder.prompt).toMatch(/\(haiku\)/)
    expect(MASTER_PROMPT).toMatch(/The team is a tree/)
    expect(MASTER_PROMPT).toMatch(/never a helper of a helper/)
  })
})
