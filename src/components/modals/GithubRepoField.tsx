import { GitBranch, Loader2, Lock, Plus, Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import { normalizeRepoUrl } from '../../lib/cloudDocuments'
import { type MessageKey, useT } from '../../lib/i18n'
import { repoSlug } from '../../lib/repoSlug'
import {
  cloudSyncRepoRemotes,
  type GithubAccount,
  githubAccount,
  type GithubRepo,
  githubRepoCreate,
  githubRepoList,
} from '../../lib/tauri'
import { Dropdown } from '../ui/Dropdown'
import controls from './controls.module.css'
import styles from './GithubRepoField.module.css'

export type RepoLinkMode = 'clone' | 'link'

const KNOWN_ERRORS = new Set([
  'gh_not_found',
  'gh_not_authenticated',
  'repo_exists',
  'invalid_repo_name',
])

type Props = {
  value: string
  onChange: (url: string) => void
  folder: string
  projectName: string
  linkMode: RepoLinkMode
  onLinkModeChange: (mode: RepoLinkMode) => void
  firstCommit: boolean
  onFirstCommitChange: (value: boolean) => void
  /** True when the chosen folder already has this repository as `origin`. */
  onFolderMatchChange: (matches: boolean) => void
}

export function GithubRepoField({
  value,
  onChange,
  folder,
  projectName,
  linkMode,
  onLinkModeChange,
  firstCommit,
  onFirstCommitChange,
  onFolderMatchChange,
}: Props) {
  const t = useT()
  const [account, setAccount] = useState<GithubAccount | null>(null)
  const [panel, setPanel] = useState<'none' | 'pick' | 'create'>('none')
  const [repos, setRepos] = useState<GithubRepo[] | null>(null)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [owner, setOwner] = useState('')
  const [repoName, setRepoName] = useState('')
  const [isPrivate, setIsPrivate] = useState(true)
  const [description, setDescription] = useState('')
  const [folderMatches, setFolderMatches] = useState(false)

  useEffect(() => {
    let cancelled = false
    void githubAccount().then((next) => {
      if (cancelled) return
      setAccount(next)
      setOwner(next.login ?? '')
    })
    return () => {
      cancelled = true
    }
  }, [])

  // A folder that is already a checkout of this repository needs neither a clone nor a link.
  useEffect(() => {
    const url = normalizeRepoUrl(value)
    if (!folder.trim() || !url) {
      setFolderMatches(false)
      onFolderMatchChange(false)
      return
    }
    let cancelled = false
    void cloudSyncRepoRemotes([folder.trim()])
      .then((remotes) => {
        if (cancelled) return
        const matches = normalizeRepoUrl(remotes[folder.trim()]) === url
        setFolderMatches(matches)
        onFolderMatchChange(matches)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folder, value])

  const ready = Boolean(account?.installed && account.authenticated)

  const explain = (raw: unknown) => {
    const code = String(raw).split(':')[0]
    setError(
      KNOWN_ERRORS.has(code)
        ? t(`crud.github.error.${code}` as MessageKey)
        : t('crud.github.error.generic', { error: String(raw) }),
    )
  }

  const openPicker = async () => {
    setPanel(panel === 'pick' ? 'none' : 'pick')
    setError(null)
    if (repos || panel === 'pick') return
    setBusy(true)
    try {
      setRepos(await githubRepoList())
    } catch (cause) {
      explain(cause)
    } finally {
      setBusy(false)
    }
  }

  const openCreate = () => {
    setPanel(panel === 'create' ? 'none' : 'create')
    setError(null)
    if (!repoName) setRepoName(repoSlug(projectName))
  }

  const create = async () => {
    setBusy(true)
    setError(null)
    try {
      const repo = await githubRepoCreate({
        name: repoName.trim(),
        owner: owner && owner !== account?.login ? owner : undefined,
        private: isPrivate,
        description: description.trim() || undefined,
      })
      onChange(repo.url)
      setRepos((current) => (current ? [repo, ...current] : current))
      // A brand-new repository is empty: the chosen folder is what fills it.
      if (folder.trim()) onLinkModeChange('link')
      setPanel('none')
    } catch (cause) {
      explain(cause)
    } finally {
      setBusy(false)
    }
  }

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const list = repos ?? []
    return needle
      ? list.filter(
          (repo) =>
            repo.nameWithOwner.toLowerCase().includes(needle) ||
            (repo.description ?? '').toLowerCase().includes(needle),
        )
      : list
  }, [repos, query])

  const owners = [account?.login, ...(account?.orgs ?? [])].filter((o): o is string => Boolean(o))

  return (
    <div className={controls.field}>
      <label className={`${controls.label} ${styles.label}`}>
        <GitBranch size={12} />
        <span>{t('crud.githubUrlLabel')}</span>
      </label>
      <input
        className={controls.input}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder="https://github.com/user/repository"
        spellCheck={false}
      />
      <div className={styles.actions}>
        <button
          type="button"
          className={`${controls.btn} ${controls.btnSm}`}
          disabled={!ready}
          aria-expanded={panel === 'pick'}
          onClick={() => void openPicker()}
        >
          <Search size={12} />
          {t('crud.github.pick')}
        </button>
        <button
          type="button"
          className={`${controls.btn} ${controls.btnSm}`}
          disabled={!ready}
          aria-expanded={panel === 'create'}
          onClick={openCreate}
        >
          <Plus size={12} />
          {t('crud.github.create')}
        </button>
        {account && ready ? (
          <span className={styles.account}>
            {t('crud.github.as', { login: account.login ?? '' })}
          </span>
        ) : null}
      </div>
      {account && !account.installed ? (
        <span className={controls.hint}>{t('crud.github.error.gh_not_found')}</span>
      ) : account && !account.authenticated ? (
        <span className={controls.hint}>{t('crud.github.error.gh_not_authenticated')}</span>
      ) : null}

      {panel === 'pick' ? (
        <div className={styles.panel}>
          <input
            className={controls.input}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('crud.github.search')}
            autoFocus
          />
          {busy && !repos ? (
            <div className={styles.status}>
              <Loader2 size={14} className={styles.spin} />
              {t('crud.github.loading')}
            </div>
          ) : (
            <ul className={styles.list} role="listbox" aria-label={t('crud.github.pick')}>
              {filtered.map((repo) => (
                <li key={repo.nameWithOwner}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={normalizeRepoUrl(value) === normalizeRepoUrl(repo.url)}
                    className={styles.repo}
                    onClick={() => {
                      onChange(repo.url)
                      onLinkModeChange('clone')
                      setPanel('none')
                    }}
                  >
                    <span className={styles.repoName}>
                      {repo.nameWithOwner}
                      {repo.isPrivate ? <Lock size={11} className={styles.lock} /> : null}
                    </span>
                    {repo.description ? (
                      <span className={styles.repoDescription}>{repo.description}</span>
                    ) : null}
                  </button>
                </li>
              ))}
              {repos && filtered.length === 0 ? (
                <li className={styles.status}>{t('crud.github.empty')}</li>
              ) : null}
            </ul>
          )}
        </div>
      ) : null}

      {panel === 'create' ? (
        <div className={styles.panel}>
          <div className={styles.row}>
            {owners.length > 1 ? (
              <Dropdown
                value={owner}
                options={owners.map((o) => ({ value: o, label: o }))}
                onChange={setOwner}
                ariaLabel={t('crud.github.owner')}
                rootClassName={styles.owner}
              />
            ) : null}
            <input
              className={controls.input}
              value={repoName}
              onChange={(event) => setRepoName(event.target.value)}
              placeholder={t('crud.github.repoName')}
              spellCheck={false}
            />
          </div>
          <input
            className={controls.input}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder={t('crud.github.description')}
          />
          <div className={styles.row}>
            <div
              className={controls.pillRow}
              role="radiogroup"
              aria-label={t('crud.github.visibility')}
            >
              <button
                type="button"
                role="radio"
                aria-checked={isPrivate}
                className={`${controls.pill} ${isPrivate ? controls.pillActive : ''}`}
                onClick={() => setIsPrivate(true)}
              >
                {t('crud.github.private')}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={!isPrivate}
                className={`${controls.pill} ${!isPrivate ? controls.pillActive : ''}`}
                onClick={() => setIsPrivate(false)}
              >
                {t('crud.github.public')}
              </button>
            </div>
            <button
              type="button"
              className={`${controls.btn} ${controls.btnPrimary} ${controls.btnSm} ${styles.push}`}
              disabled={busy || !repoName.trim()}
              onClick={() => void create()}
            >
              {busy ? <Loader2 size={12} className={styles.spin} /> : <Plus size={12} />}
              {t('crud.github.createConfirm')}
            </button>
          </div>
        </div>
      ) : null}

      {error ? <span className={styles.error}>{error}</span> : null}

      {value.trim() && folder.trim() ? (
        folderMatches ? (
          <span className={controls.hint}>{t('crud.github.folderMatches')}</span>
        ) : (
          <div className={styles.choices} role="radiogroup" aria-label={t('crud.github.useFolder')}>
            <label className={styles.choice}>
              <input
                type="radio"
                checked={linkMode === 'link'}
                onChange={() => onLinkModeChange('link')}
              />
              <span>{t('crud.github.modeLink')}</span>
            </label>
            {linkMode === 'link' ? (
              <label className={`${styles.choice} ${styles.nested}`}>
                <input
                  type="checkbox"
                  checked={firstCommit}
                  onChange={(event) => onFirstCommitChange(event.target.checked)}
                />
                <span>{t('crud.github.firstCommit')}</span>
              </label>
            ) : null}
            <label className={styles.choice}>
              <input
                type="radio"
                checked={linkMode === 'clone'}
                onChange={() => onLinkModeChange('clone')}
              />
              <span>{t('crud.github.modeClone')}</span>
            </label>
          </div>
        )
      ) : (
        <span className={controls.hint}>{t('crud.githubUrlHint')}</span>
      )}
    </div>
  )
}
