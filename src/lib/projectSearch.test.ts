import { describe, expect, it } from 'vitest'

import { searchProjects } from './projectSearch'
import type { Group, Project } from './types'

const project = (id: string, name: string, extra: Partial<Project> = {}): Project => ({
  id,
  name,
  groupId: null,
  terminals: [],
  layoutMode: 'auto',
  collapsed: true,
  createdAt: 0,
  ...extra,
})

const projects = [
  project('a', 'Athena', { acronym: 'ATHN' }),
  project('f', 'Flow'),
  project('w', 'Website Xandy'),
  project('h', 'Hipipe', { archived: true }),
]
const groups: Group[] = [
  { id: 'g', name: 'Projetos Higrow', projectIds: ['f'] } as unknown as Group,
]

describe('searchProjects', () => {
  it('finds a project by name and shows its group', () => {
    const [first] = searchProjects(projects, groups, 'flow')
    expect(first.project.id).toBe('f')
    expect(first.group).toBe('Projetos Higrow')
  })

  it('matches the acronym, a word start and letters in order', () => {
    expect(searchProjects(projects, groups, 'athn')[0].project.id).toBe('a')
    expect(searchProjects(projects, groups, 'xandy')[0].project.id).toBe('w')
    expect(searchProjects(projects, groups, 'wbx')[0].project.id).toBe('w')
  })

  it('leaves archived projects out and lists recent ones first without a query', () => {
    expect(searchProjects(projects, groups, 'hipipe')).toEqual([])
    expect(searchProjects(projects, groups, '', ['w']).map((hit) => hit.project.id)[0]).toBe('w')
  })
})
