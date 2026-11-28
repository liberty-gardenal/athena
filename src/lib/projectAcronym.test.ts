import { describe, expect, it } from 'vitest'

import {
  backfillAcronyms,
  deriveAcronym,
  normalizeAcronym,
  projectAcronym,
  uniqueAcronym,
} from './projectAcronym'

describe('deriveAcronym', () => {
  it('takes the initials of several words', () => {
    expect(deriveAcronym('Corte Viral')).toBe('CV')
    expect(deriveAcronym('grand-master-context')).toBe('GMC')
    expect(deriveAcronym('superApp2')).toBe('SA2')
  })

  it('compresses one long word to its first letter and consonants', () => {
    expect(deriveAcronym('Athena')).toBe('ATHN')
    expect(deriveAcronym('Beacon')).toBe('BCN')
  })

  it('keeps a short word whole and folds accents', () => {
    expect(deriveAcronym('api')).toBe('API')
    expect(deriveAcronym('Ação')).toBe('ACAO')
  })

  it('never returns an empty code', () => {
    expect(deriveAcronym('---')).toBe('PRJ')
  })
})

describe('normalizeAcronym', () => {
  it('keeps four uppercase letters or digits', () => {
    expect(normalizeAcronym('at-h n 99')).toBe('ATHN')
    expect(normalizeAcronym('x1')).toBe('X1')
  })
})

describe('uniqueAcronym', () => {
  it('adds a digit when the code is taken', () => {
    expect(uniqueAcronym('ATHN', ['ATHN'])).toBe('ATH2')
    expect(uniqueAcronym('ATHN', ['athn', 'ATH2'])).toBe('ATH3')
    expect(uniqueAcronym('CV', [])).toBe('CV')
  })
})

describe('backfillAcronyms', () => {
  it('fills only the missing ones and keeps them unique', () => {
    const out = backfillAcronyms([
      { name: 'Athena', acronym: 'ATHN' },
      { name: 'Athenas' },
      { name: 'Corte Viral' },
    ])
    expect(out.map((p) => p.acronym)).toEqual(['ATHN', 'ATH2', 'CV'])
  })

  it('returns the same array when nothing is missing', () => {
    const list = [{ name: 'A', acronym: 'A' }]
    expect(backfillAcronyms(list)).toBe(list)
  })
})

describe('projectAcronym', () => {
  it('prefers the saved code', () => {
    expect(projectAcronym({ name: 'Athena', acronym: 'ATN' })).toBe('ATN')
    expect(projectAcronym({ name: 'Athena' })).toBe('ATHN')
  })
})
