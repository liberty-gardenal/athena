import { Brain, FolderOpen, RefreshCw, Search } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'

import { pickDirectory } from '../../lib/dialog'
import { useT } from '../../lib/i18n'
import { type BrainGraphMode, useBrainStore } from '../../stores/brainStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { StateNotice } from '../ui/StateNotice'
import { BrainForceGraph, type BrainGraphNode } from './BrainForceGraph'
import { BrainNote } from './BrainNote'
import styles from './SecondBrain.module.css'

/** Waits for a pause in typing so every keystroke is not a query. */
const SEARCH_DEBOUNCE_MS = 180

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}

/** Where to start: turn it on, or choose the vault. */
function Setup() {
  const t = useT()
  const enabled = useProjectsStore((s) => s.preferences.enabledFeatures.secondBrain)
  const setPreferences = useProjectsStore((s) => s.setPreferences)
  const open = useBrainStore((s) => s.open)

  const choose = async () => {
    const vault = await pickDirectory()
    if (!vault) return
    setPreferences({ secondBrainVault: vault })
    await open()
  }

  if (!enabled) {
    return (
      <StateNotice
        kind="empty"
        title={t('brain.offTitle')}
        hint={t('brain.offHint')}
        action={{
          label: t('brain.turnOn'),
          run: () => {
            const { enabledFeatures } = useProjectsStore.getState().preferences
            setPreferences({ enabledFeatures: { ...enabledFeatures, secondBrain: true } })
            void open()
          },
        }}
      />
    )
  }
  return (
    <StateNotice
      kind="empty"
      title={t('brain.noVaultTitle')}
      hint={t('brain.noVaultHint')}
      action={{ label: t('brain.chooseVault'), run: () => void choose() }}
    />
  )
}

function SearchColumn() {
  const t = useT()
  const query = useBrainStore((s) => s.query)
  const results = useBrainStore((s) => s.results)
  const searching = useBrainStore((s) => s.searching)
  const selected = useBrainStore((s) => s.selected)
  const search = useBrainStore((s) => s.search)
  const select = useBrainStore((s) => s.select)
  const [draft, setDraft] = useState(query)
  const timer = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    [],
  )

  const onChange = (value: string) => {
    setDraft(value)
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => void search(value), SEARCH_DEBOUNCE_MS)
  }

  return (
    <aside className={styles.searchColumn} aria-label={t('brain.searchLabel')}>
      <label className={styles.searchBox}>
        <Search size={14} />
        <input
          autoFocus
          value={draft}
          placeholder={t('brain.searchPlaceholder')}
          onChange={(event) => onChange(event.target.value)}
          aria-label={t('brain.searchLabel')}
        />
      </label>
      <div className={styles.results}>
        {draft.trim() && !searching && results.length === 0 ? (
          <span className={styles.muted}>{t('brain.noResults')}</span>
        ) : null}
        {!draft.trim() ? <span className={styles.muted}>{t('brain.searchHint')}</span> : null}
        {results.map((hit) => (
          <button
            key={`${hit.path}:${hit.lines[0]}`}
            type="button"
            className={styles.hit}
            data-active={hit.path === selected}
            onClick={() => void select(hit.path)}
          >
            <span className={styles.hitTitle}>{hit.title}</span>
            {hit.heading && hit.heading !== hit.title ? (
              <span className={styles.hitHeading}>{hit.heading}</span>
            ) : null}
            <span className={styles.hitSnippet}>{hit.snippet}</span>
            <span className={styles.hitMeta}>
              {hit.path} · {t('brain.lines', { from: hit.lines[0], to: hit.lines[1] })} ·{' '}
              {t('brain.tokens', { count: formatTokens(hit.tokens) })}
            </span>
          </button>
        ))}
      </div>
    </aside>
  )
}

export function SecondBrain() {
  const t = useT()
  const status = useBrainStore((s) => s.status)
  const error = useBrainStore((s) => s.error)
  const stats = useBrainStore((s) => s.stats)
  const binaryPath = useBrainStore((s) => s.binaryPath)
  const reindexing = useBrainStore((s) => s.reindexing)
  const graph = useBrainStore((s) => s.graph)
  const graphMode = useBrainStore((s) => s.graphMode)
  const results = useBrainStore((s) => s.results)
  const selected = useBrainStore((s) => s.selected)
  const open = useBrainStore((s) => s.open)
  const reindex = useBrainStore((s) => s.reindex)
  const setGraphMode = useBrainStore((s) => s.setGraphMode)
  const select = useBrainStore((s) => s.select)
  const enabled = useProjectsStore((s) => s.preferences.enabledFeatures.secondBrain)
  const chosenVault = useProjectsStore((s) => s.preferences.secondBrainVault)
  const [noteExpanded, setNoteExpanded] = useState(false)

  useEffect(() => {
    if (enabled) void open()
  }, [enabled, chosenVault, open])

  const nodes = useMemo<BrainGraphNode[]>(
    () =>
      (graph?.nodes ?? []).map((node) => ({
        id: node.id,
        label: node.label,
        group: node.group,
        weight: node.backlinks,
      })),
    [graph],
  )
  const highlighted = useMemo(() => new Set(results.map((hit) => hit.path)), [results])

  if (!enabled || status === 'noVault') {
    return (
      <div className={styles.root}>
        <Setup />
      </div>
    )
  }
  if (status === 'error') {
    return (
      <div className={styles.root}>
        <StateNotice
          kind="error"
          title={t('brain.errorTitle')}
          hint={error ?? undefined}
          onRetry={() => void open()}
        />
      </div>
    )
  }
  if (status !== 'ready' || !stats) {
    return (
      <div className={styles.root}>
        <StateNotice kind="loading" title={t('brain.indexing')} hint={t('brain.indexingHint')} />
      </div>
    )
  }

  const modes: BrainGraphMode[] = ['vault', 'local']
  return (
    <div className={styles.root}>
      <header className={styles.header}>
        <Brain size={16} className={styles.headerIcon} />
        <div className={styles.identity}>
          <span className={styles.title}>{t('brain.title')}</span>
          <span className={styles.stats}>
            {t('brain.stats', {
              notes: stats.notes,
              links: graph?.edgeCount ?? 0,
            })}
            {stats.tokensWholeFile > 0
              ? ` · ${t('brain.savings', {
                  pct: Math.round(stats.savingsPct),
                  served: formatTokens(stats.tokensServed),
                })}`
              : ''}
          </span>
        </div>
        <div className={styles.segmented} role="tablist" aria-label={t('brain.graphMode')}>
          {modes.map((mode) => (
            <button
              key={mode}
              type="button"
              role="tab"
              aria-selected={graphMode === mode}
              className={styles.segment}
              disabled={mode === 'local' && !selected}
              onClick={() => void setGraphMode(mode)}
            >
              {mode === 'vault' ? t('brain.modeVault') : t('brain.modeLocal')}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={styles.action}
          onClick={() => void reindex()}
          disabled={reindexing}
          title={t('brain.reindexHint')}
        >
          <RefreshCw size={13} className={reindexing ? styles.spin : undefined} />
          {t('brain.reindex')}
        </button>
        <button
          type="button"
          className={styles.iconButton}
          onClick={() => {
            void pickDirectory({ defaultPath: stats.vault }).then((vault) => {
              if (vault) useProjectsStore.getState().setPreferences({ secondBrainVault: vault })
            })
          }}
          title={t('brain.changeVault')}
          aria-label={t('brain.changeVault')}
        >
          <FolderOpen size={14} />
        </button>
      </header>
      {binaryPath ? null : (
        <div className={styles.banner}>
          <StateNotice
            kind="error"
            compact
            title={t('brain.binaryMissingTitle')}
            hint={t('brain.binaryMissingHint')}
          />
        </div>
      )}
      <div className={styles.body} data-note-expanded={noteExpanded}>
        <SearchColumn />
        <main className={styles.graphArea}>
          {graph && graph.nodes.length > 0 ? (
            <>
              <BrainForceGraph
                nodes={nodes}
                edges={graph.edges}
                className={styles.canvas}
                selected={selected}
                highlighted={highlighted}
                onSelect={(id) => void select(id)}
              />
              <span className={styles.graphHint}>{t('brain.graphHint')}</span>
              {graph.truncated ? (
                <span className={styles.truncated}>
                  {t('brain.truncated', { shown: graph.nodes.length, total: graph.nodeCount })}
                </span>
              ) : null}
            </>
          ) : (
            <StateNotice kind="empty" title={t('brain.emptyGraph')} />
          )}
        </main>
        <BrainNote expanded={noteExpanded} onToggleExpand={() => setNoteExpanded((v) => !v)} />
      </div>
    </div>
  )
}
