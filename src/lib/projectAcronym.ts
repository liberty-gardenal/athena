import type { Project } from './types'

/** Longest acronym a project can carry. */
export const ACRONYM_MAX = 4

/** Uppercase letters and digits only, at most four. Accents are folded first (Ação → ACAO). */
export function normalizeAcronym(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, ACRONYM_MAX)
}

function words(name: string): string[] {
  return (
    (name ?? '')
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      // Split camelCase and digits off letters: "superApp2" → super App 2.
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/([A-Za-z])(\d)/g, '$1 $2')
      .split(/[^A-Za-z0-9]+/)
      .filter(Boolean)
  )
}

/**
 * A short code from a project name: the initials of several words ("Corte Viral" → CV,
 * "grand master context" → GMC), or the first letter and the consonants of one word
 * ("Athena" → ATHN). Not unique; `uniqueAcronym` settles clashes.
 */
export function deriveAcronym(name: string): string {
  const parts = words(name)
  if (parts.length === 0) return 'PRJ'
  if (parts.length > 1) {
    const initials = normalizeAcronym(parts.map((part) => part[0]).join(''))
    if (initials.length >= 2) return initials
  }
  const word = parts.join('').toUpperCase()
  if (word.length <= ACRONYM_MAX) return word
  const consonants = word.slice(1).replace(/[AEIOU]/g, '')
  const code = (word[0] + consonants).slice(0, ACRONYM_MAX)
  return code.length >= 3 ? code : word.slice(0, ACRONYM_MAX)
}

/** `wanted`, or a variant that no other project uses (ATHN → ATH2 → ATH3…). */
export function uniqueAcronym(wanted: string, taken: Iterable<string>): string {
  const used = new Set(Array.from(taken, (code) => code.toUpperCase()))
  const base = normalizeAcronym(wanted) || 'PRJ'
  if (!used.has(base)) return base
  for (let n = 2; n < 100; n += 1) {
    const suffix = String(n)
    const candidate = base.slice(0, ACRONYM_MAX - suffix.length) + suffix
    if (!used.has(candidate)) return candidate
  }
  return base
}

/** Gives every project without an acronym one, unique among the others. */
export function backfillAcronyms<P extends Pick<Project, 'name' | 'acronym'>>(projects: P[]): P[] {
  if (projects.every((project) => project.acronym)) return projects
  const taken = projects.flatMap((project) => (project.acronym ? [project.acronym] : []))
  return projects.map((project) => {
    if (project.acronym) return project
    const acronym = uniqueAcronym(deriveAcronym(project.name), taken)
    taken.push(acronym)
    return { ...project, acronym }
  })
}

/** The project's acronym, deriving one when an older record has none. */
export function projectAcronym(project: Pick<Project, 'name' | 'acronym'>): string {
  return project.acronym || deriveAcronym(project.name)
}
