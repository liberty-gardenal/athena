import { projectAcronym } from './projectAcronym'
import type { Group, Project } from './types'

export type ProjectHit = { project: Project; group: string | null; score: number }

function fold(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
}

/** How well `query` names the project: acronym and name start first, then words, then anywhere. */
function score(project: Project, query: string): number {
  const name = fold(project.name)
  const acronym = projectAcronym(project).toLowerCase()
  if (acronym === query) return 100
  if (name === query) return 95
  if (name.startsWith(query)) return 80
  if (name.split(/[^a-z0-9]+/).some((word) => word.startsWith(query))) return 60
  if (name.includes(query)) return 40
  const folder = fold(project.defaultCwd ?? project.terminals[0]?.cwd ?? '')
  if (folder.split('/').pop()?.includes(query)) return 30
  // Letters in order ("athn" in "athena"): a loose last resort.
  let at = 0
  for (const char of name) if (char === query[at]) at += 1
  return at === query.length ? 10 : 0
}

/**
 * Projects for the ⌘K search: everything visible (archived and hidden ones stay out), best match
 * first; with no query, the most recent ones lead.
 */
export function searchProjects(
  projects: Project[],
  groups: Group[],
  query: string,
  recent: readonly string[] = [],
): ProjectHit[] {
  const groupOf = new Map<string, string>()
  for (const group of groups) for (const id of group.projectIds) groupOf.set(id, group.name)
  const needle = fold(query.trim())
  const visible = projects.filter((project) => !project.archived && !project.hidden)
  const hits = visible.map((project) => ({
    project,
    group: groupOf.get(project.id) ?? null,
    score: needle ? score(project, needle) : 0,
  }))
  if (!needle) {
    const rank = (id: string) => {
      const at = recent.indexOf(id)
      return at === -1 ? Number.MAX_SAFE_INTEGER : at
    }
    return hits.sort((a, b) => rank(a.project.id) - rank(b.project.id))
  }
  return hits
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || a.project.name.localeCompare(b.project.name))
}
