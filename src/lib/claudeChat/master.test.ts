import { describe, expect, it } from 'vitest'

import { MASTER_AGENTS, MASTER_PROMPT, masterArgs } from './master'

describe('master mode', () => {
  it('hands Claude a team with a model each and the lead instruction', () => {
    const args = masterArgs()
    expect(args[0]).toBe('--agents')
    const team = JSON.parse(args[1]) as typeof MASTER_AGENTS
    expect(Object.keys(team)).toEqual(['scout', 'builder', 'architect', 'reviewer'])
    expect(team.scout.model).toBe('fable')
    expect(team.architect.model).toBe('opus')
    for (const agent of Object.values(team)) expect(agent.description && agent.prompt).toBeTruthy()
    expect(args.slice(2)).toEqual(['--append-system-prompt', MASTER_PROMPT])
  })

  it('tells the lead to run parts in parallel and keep small work to itself', () => {
    expect(MASTER_PROMPT).toMatch(/parallel/)
    expect(MASTER_PROMPT).toMatch(/fable/)
    expect(MASTER_PROMPT).toMatch(/opus/)
    expect(MASTER_PROMPT).toMatch(/never delegate those/)
    expect(MASTER_PROMPT).toMatch(/default way of working/)
  })
})
