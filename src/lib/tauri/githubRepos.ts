import { invoke } from '@tauri-apps/api/core'

export type GithubRepo = {
  name: string
  nameWithOwner: string
  url: string
  isPrivate: boolean
  description: string | null
  updatedAt: string | null
}

export type GithubAccount = {
  installed: boolean
  authenticated: boolean
  login: string | null
  orgs: string[]
}

export type GithubLinkOutcome = {
  initialized: boolean
  committed: boolean
  pushed: boolean
  /** Secret-looking files that would have been committed; when present nothing was committed. */
  blockedFiles: string[]
  message: string | null
}

export function githubAccount(): Promise<GithubAccount> {
  return invoke('github_account')
}

export function githubRepoList(): Promise<GithubRepo[]> {
  return invoke('github_repo_list')
}

export function githubRepoCreate(args: {
  name: string
  owner?: string
  private: boolean
  description?: string
}): Promise<GithubRepo> {
  return invoke('github_repo_create', { args })
}

export function githubLinkFolder(args: {
  folder: string
  url: string
  firstCommit: boolean
  message?: string
}): Promise<GithubLinkOutcome> {
  return invoke('github_link_folder', { args })
}
