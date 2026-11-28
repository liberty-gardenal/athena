import {
  BookOpen,
  ExternalLink,
  Maximize2,
  Minimize2,
  PanelRightClose,
  Pencil,
  Save,
  X,
} from 'lucide-react'
import { type MouseEvent, useEffect, useMemo, useState } from 'react'

import { useT } from '../../lib/i18n'
import { brainOpenInObsidian } from '../../lib/tauri'
import { isLightTheme } from '../../lib/themes'
import { useBrainStore } from '../../stores/brainStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { MarkdownRenderer } from '../MarkdownPane/MarkdownRenderer'
import { StateNotice } from '../ui/StateNotice'
import { LINK_PREFIX, linkifyWikilinks, resolveTarget, splitFrontmatter } from './noteText'
import styles from './SecondBrain.module.css'

/** Past this size the reader shows the start of the note; editing still loads all of it. */
const READ_LIMIT_CHARS = 120_000

export function BrainNote({
  expanded,
  onToggleExpand,
  onHide,
}: {
  expanded: boolean
  onToggleExpand: () => void
  /** Folds the panel to a slim rail; the note stays selected. */
  onHide: () => void
}) {
  const t = useT()
  const selected = useBrainStore((s) => s.selected)
  const note = useBrainStore((s) => s.note)
  const content = useBrainStore((s) => s.preview)
  const graph = useBrainStore((s) => s.graph)
  const select = useBrainStore((s) => s.select)
  const saveNote = useBrainStore((s) => s.saveNote)
  const pushToast = useUiStore((s) => s.pushToast)
  const dark = useProjectsStore((s) => !isLightTheme(s.preferences.uiTheme))
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setEditing(false)
  }, [selected])

  const paths = useMemo(() => (graph?.nodes ?? []).map((node) => node.id), [graph])
  const { frontmatter, body } = useMemo(() => splitFrontmatter(content ?? ''), [content])
  const readable = useMemo(() => {
    const clipped = body.length > READ_LIMIT_CHARS ? body.slice(0, READ_LIMIT_CHARS) : body
    return linkifyWikilinks(clipped)
  }, [body])
  const dirty = editing && draft !== content

  const follow = (event: MouseEvent<HTMLDivElement>) => {
    const anchor = (event.target as HTMLElement).closest('a')
    const href = anchor?.getAttribute('href') ?? ''
    if (!href.startsWith(LINK_PREFIX)) return
    event.preventDefault()
    const target = resolveTarget(decodeURIComponent(href.slice(LINK_PREFIX.length)), paths)
    if (target) void select(target)
    else pushToast({ title: t('brain.title'), body: t('brain.linkMissing') })
  }

  const save = async () => {
    if (!selected || !dirty) return
    setSaving(true)
    try {
      await saveNote(selected, draft)
      setEditing(false)
      pushToast({ title: t('brain.title'), body: t('brain.saved') })
    } catch (cause) {
      pushToast({ title: t('brain.title'), body: t('brain.saveError', { error: String(cause) }) })
    } finally {
      setSaving(false)
    }
  }

  if (!selected) {
    return (
      <aside className={styles.noteColumn} data-expanded={expanded}>
        <StateNotice kind="empty" title={t('brain.pickNoteTitle')} hint={t('brain.pickNoteHint')} />
      </aside>
    )
  }
  if (!note || content === null) {
    return (
      <aside className={styles.noteColumn} data-expanded={expanded}>
        <StateNotice kind="loading" title={t('brain.opening')} compact />
      </aside>
    )
  }

  const links = (label: string, list: string[]) =>
    list.length > 0 ? (
      <section className={styles.linkGroup}>
        <span className={styles.groupTitle}>
          {label} · {list.length}
        </span>
        {list.map((path) => (
          <button
            key={path}
            type="button"
            className={styles.link}
            onClick={() => void select(path)}
            title={path}
          >
            {path.split('/').pop()?.replace(/\.md$/, '')}
          </button>
        ))}
      </section>
    ) : null

  return (
    <aside className={styles.noteColumn} data-expanded={expanded} aria-label={note.title}>
      <header className={styles.noteHeader}>
        <div className={styles.noteIdentity}>
          <span className={styles.noteTitle}>{note.title}</span>
          <span className={styles.notePath}>{note.path}</span>
        </div>
        <div className={styles.noteActions}>
          <div className={styles.segmented} role="tablist" aria-label={t('brain.noteMode')}>
            <button
              type="button"
              role="tab"
              aria-selected={!editing}
              className={styles.segment}
              onClick={() => {
                if (dirty && !window.confirm(t('brain.discardEdits'))) return
                setEditing(false)
              }}
            >
              <BookOpen size={12} /> {t('brain.read')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={editing}
              className={styles.segment}
              onClick={() => {
                setDraft(content)
                setEditing(true)
              }}
            >
              <Pencil size={12} /> {t('brain.edit')}
            </button>
          </div>
          <button
            type="button"
            className={styles.iconButton}
            onClick={onToggleExpand}
            title={expanded ? t('brain.collapse') : t('brain.expand')}
            aria-label={expanded ? t('brain.collapse') : t('brain.expand')}
          >
            {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
          <button
            type="button"
            className={styles.iconButton}
            onClick={() => void brainOpenInObsidian(note.path)}
            title={t('brain.openInObsidian')}
            aria-label={t('brain.openInObsidian')}
          >
            <ExternalLink size={14} />
          </button>
          <button
            type="button"
            className={styles.iconButton}
            onClick={onHide}
            title={t('brain.hideNote')}
            aria-label={t('brain.hideNote')}
          >
            <PanelRightClose size={14} />
          </button>
        </div>
      </header>
      {editing ? (
        <div className={styles.editor}>
          <textarea
            className={styles.editorArea}
            value={draft}
            spellCheck={false}
            autoFocus
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                event.preventDefault()
                void save()
              }
            }}
            aria-label={t('brain.edit')}
          />
          <footer className={styles.editorBar}>
            <span className={styles.notePath}>
              {dirty ? t('brain.unsaved') : t('brain.noChanges')}
            </span>
            <button
              type="button"
              className={styles.action}
              onClick={() => {
                if (dirty && !window.confirm(t('brain.discardEdits'))) return
                setEditing(false)
              }}
            >
              <X size={13} /> {t('brain.cancel')}
            </button>
            <button
              type="button"
              className={styles.primary}
              disabled={!dirty || saving}
              onClick={() => void save()}
            >
              <Save size={13} /> {saving ? t('brain.saving') : t('brain.save')}
            </button>
          </footer>
        </div>
      ) : (
        <div className={styles.noteBody}>
          {links(t('brain.backlinks'), note.backlinks)}
          {links(t('brain.linksOut'), note.linksOut)}
          {frontmatter ? (
            <details className={styles.frontmatter}>
              <summary>{t('brain.properties')}</summary>
              <pre>{frontmatter}</pre>
            </details>
          ) : null}
          <div className={styles.preview} onClick={follow}>
            <MarkdownRenderer content={readable} dark={dark} />
            {body.length > READ_LIMIT_CHARS ? (
              <p className={styles.notePath}>{t('brain.readClipped')}</p>
            ) : null}
          </div>
        </div>
      )}
    </aside>
  )
}
