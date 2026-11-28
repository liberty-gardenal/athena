import { describe, expect, it } from 'vitest'

import { manualAgentMessage, manualAgentTitle } from './manualAgent'

describe('manual agents', () => {
  it('asks the lead for one Claude subagent on the chosen model', () => {
    const text = manualAgentMessage({ kind: 'claude', model: 'haiku' }, 'List the routes\nin src/')
    expect(text).toContain('model "haiku"')
    expect(text).toContain('description "List the routes"')
    expect(text.endsWith('List the routes\nin src/')).toBe(true)
  })

  it('hands a cousin task through cousin_run with its mode', () => {
    const text = manualAgentMessage(
      { kind: 'cousin', cousin: 'codex', mode: 'write' },
      'Fix the failing test',
    )
    expect(text).toContain('cousin_run tool: agent "codex", mode "write"')
  })

  it('keeps titles short', () => {
    expect(manualAgentTitle('x'.repeat(80))).toHaveLength(58)
  })
})
