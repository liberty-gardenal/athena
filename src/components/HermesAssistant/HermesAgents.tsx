import { Loader2, Pencil, Plus, RefreshCw, Search, Trash2, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import { useT } from '../../lib/i18n'
import {
  type HermesProfile,
  hermesProfileCreate,
  hermesProfileDelete,
  hermesProfileInstructions,
  hermesProfileUpdate,
} from '../../lib/tauri/hermes'
import { GROUP_COLORS, type HermesAgentPrefs } from '../../lib/types'
import { hermesAgentChatId, useClaudeChatStore } from '../../stores/claudeChatStore'
import { useProjectsStore } from '../../stores/projectsStore'
import styles from './HermesAssistant.module.css'

const EMPTY_AGENTS: Record<string, HermesAgentPrefs> = {}

/** A Hermes profile name from what the person typed: "Pesquisa Web" → "pesquisa-web". */
export function profileSlug(label: string): string {
  return label
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
}

export function agentLabel(profile: HermesProfile, prefs: HermesAgentPrefs | undefined): string {
  if (prefs?.label) return prefs.label
  if (profile.displayName) return profile.displayName
  return profile.name === 'default' ? 'Hermes' : profile.name
}

/** The agent's avatar: its emoji, else its first letter, on its color. */
export function AgentAvatar({
  label,
  prefs,
  size = 28,
}: {
  label: string
  prefs: HermesAgentPrefs | undefined
  size?: number
}) {
  return (
    <span
      className={styles.agentAvatar}
      style={{
        width: size,
        height: size,
        fontSize: size * 0.46,
        ...(prefs?.color ? { background: prefs.color } : {}),
      }}
      aria-hidden="true"
    >
      {prefs?.emoji || label.charAt(0).toUpperCase()}
    </span>
  )
}

function lastAnswer(items: readonly { kind: string; blocks?: unknown[] }[] | undefined): string {
  if (!items) return ''
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (item.kind !== 'assistant' || !item.blocks) continue
    for (let b = item.blocks.length - 1; b >= 0; b -= 1) {
      const block = item.blocks[b] as { type?: string; text?: string }
      if (block.type === 'text' && block.text?.trim()) {
        return block.text.trim().replace(/\s+/g, ' ').slice(0, 80)
      }
    }
  }
  return ''
}

type RowState = 'working' | 'waiting' | 'unread' | 'idle'

function AgentRow({
  profile,
  prefs,
  active,
  unread,
  onSelect,
  onEdit,
  onDelete,
}: {
  profile: HermesProfile
  prefs: HermesAgentPrefs | undefined
  active: boolean
  unread: boolean
  onSelect: () => void
  onEdit: () => void
  onDelete: () => void
}) {
  const t = useT()
  const chatId = hermesAgentChatId(profile.name)
  const busy = useClaudeChatStore((s) => s.chats[chatId]?.busy ?? false)
  const waiting = useClaudeChatStore((s) => (s.chats[chatId]?.pending.length ?? 0) > 0)
  const preview = useClaudeChatStore((s) => lastAnswer(s.chats[chatId]?.items))
  const label = agentLabel(profile, prefs)
  const state: RowState = waiting ? 'waiting' : busy ? 'working' : unread ? 'unread' : 'idle'
  const status =
    state === 'working'
      ? t('hermesAgents.working')
      : state === 'waiting'
        ? t('hermesAgents.waiting')
        : preview || profile.description || profile.model || t('hermesAgents.ready')

  return (
    <div className={styles.agentRow} data-active={active} data-state={state}>
      <button
        type="button"
        className={styles.agentMain}
        onClick={onSelect}
        aria-current={active ? 'true' : undefined}
        title={profile.description || label}
      >
        <AgentAvatar label={label} prefs={prefs} />
        <span className={styles.agentText}>
          <span className={styles.agentName}>{label}</span>
          <span className={styles.agentStatus}>{status}</span>
        </span>
        {state !== 'idle' ? <span className={styles.agentDot} data-state={state} /> : null}
      </button>
      <span className={styles.agentTools}>
        <button
          type="button"
          className={styles.agentTool}
          onClick={onEdit}
          title={t('hermesAgents.edit')}
          aria-label={t('hermesAgents.edit')}
        >
          <Pencil size={12} />
        </button>
        {profile.name !== 'default' ? (
          <button
            type="button"
            className={styles.agentTool}
            onClick={onDelete}
            title={t('hermesAgents.delete')}
            aria-label={t('hermesAgents.delete')}
          >
            <Trash2 size={12} />
          </button>
        ) : null}
      </span>
    </div>
  )
}

/** The side list of Hermes agents, with search, status and the button to create one. */
export function HermesAgentList({
  profiles,
  loading,
  error,
  active,
  unread,
  onSelect,
  onCreate,
  onEdit,
  onDelete,
  onRefresh,
}: {
  profiles: HermesProfile[]
  loading: boolean
  error: string | null
  active: string
  unread: ReadonlySet<string>
  onSelect: (name: string) => void
  onCreate: () => void
  onEdit: (profile: HermesProfile) => void
  onDelete: (profile: HermesProfile) => void
  onRefresh: () => void
}) {
  const t = useT()
  const agents = useProjectsStore((s) => s.preferences.hermesAgents ?? EMPTY_AGENTS)
  const [query, setQuery] = useState('')
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return profiles
    return profiles.filter((profile) =>
      [agentLabel(profile, agents[profile.name]), profile.name, profile.description ?? '']
        .join(' ')
        .toLowerCase()
        .includes(needle),
    )
  }, [profiles, agents, query])

  return (
    <aside className={styles.agentList} aria-label={t('hermesAgents.title')}>
      <div className={styles.agentListHead}>
        <span className={styles.agentListTitle}>{t('hermesAgents.title')}</span>
        <button
          type="button"
          className={styles.iconAction}
          onClick={onRefresh}
          title={t('hermesAgents.refresh')}
          aria-label={t('hermesAgents.refresh')}
        >
          {loading ? <Loader2 size={13} className={styles.spin} /> : <RefreshCw size={13} />}
        </button>
        <button
          type="button"
          className={styles.iconAction}
          onClick={onCreate}
          title={t('hermesAgents.new')}
          aria-label={t('hermesAgents.new')}
        >
          <Plus size={15} />
        </button>
      </div>
      {profiles.length > 4 ? (
        <label className={styles.agentSearch}>
          <Search size={12} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('hermesAgents.search')}
            aria-label={t('hermesAgents.search')}
          />
        </label>
      ) : null}
      <div className={styles.agentRows}>
        {shown.map((profile) => (
          <AgentRow
            key={profile.name}
            profile={profile}
            prefs={agents[profile.name]}
            active={profile.name === active}
            unread={unread.has(profile.name)}
            onSelect={() => onSelect(profile.name)}
            onEdit={() => onEdit(profile)}
            onDelete={() => onDelete(profile)}
          />
        ))}
        {error ? <p className={styles.setupError}>{error}</p> : null}
      </div>
      <button type="button" className={styles.agentNew} onClick={onCreate}>
        <Plus size={13} />
        {t('hermesAgents.new')}
      </button>
    </aside>
  )
}

/**
 * Creating or editing an agent: its name, what it does (the description Hermes routes by), its
 * instructions (`SOUL.md`) and its look in Athena.
 */
export function AgentSheet({
  host,
  editing,
  taken,
  onClose,
  onSaved,
}: {
  host: string | undefined
  /** The agent being edited; null creates a new one. */
  editing: HermesProfile | null
  taken: string[]
  onClose: () => void
  onSaved: (name: string) => void
}) {
  const t = useT()
  const agents = useProjectsStore((s) => s.preferences.hermesAgents ?? EMPTY_AGENTS)
  const setPreferences = useProjectsStore((s) => s.setPreferences)
  const prefs = editing ? agents[editing.name] : undefined
  const [label, setLabel] = useState(editing ? agentLabel(editing, prefs) : '')
  const [description, setDescription] = useState(editing?.description ?? '')
  const [instructions, setInstructions] = useState('')
  const [loadedInstructions, setLoadedInstructions] = useState(!editing)
  const [emoji, setEmoji] = useState(prefs?.emoji ?? '')
  const [color, setColor] = useState(
    prefs?.color ?? GROUP_COLORS[taken.length % GROUP_COLORS.length],
  )
  const [state, setState] = useState<{ busy: boolean; error: string | null }>({
    busy: false,
    error: null,
  })

  useEffect(() => {
    if (!editing) return
    let alive = true
    hermesProfileInstructions(host, editing.name)
      .then((text) => alive && setInstructions(text.trim()))
      .catch(() => undefined)
      .finally(() => alive && setLoadedInstructions(true))
    return () => {
      alive = false
    }
  }, [editing, host])

  const name = editing ? editing.name : profileSlug(label)
  const clash = !editing && taken.includes(name)
  const canSave = Boolean(label.trim()) && Boolean(name) && !clash && !state.busy

  const save = async () => {
    if (!canSave) return
    setState({ busy: true, error: null })
    try {
      if (editing) {
        // The main agent's SOUL and description live in Hermes' own setup; only its look changes.
        if (editing.name !== 'default') {
          await hermesProfileUpdate(host, name, description, instructions)
        }
      } else {
        await hermesProfileCreate(host, name, description, instructions)
      }
      const all = useProjectsStore.getState().preferences.hermesAgents ?? {}
      setPreferences({
        hermesAgents: {
          ...all,
          [name]: { ...all[name], label: label.trim(), emoji: emoji.trim(), color },
        },
      })
      onSaved(name)
    } catch (cause) {
      setState({ busy: false, error: String(cause) })
    }
  }

  return (
    <div className={styles.sheetBackdrop} onClick={onClose}>
      <form
        className={styles.sheet}
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault()
          void save()
        }}
        aria-label={editing ? t('hermesAgents.edit') : t('hermesAgents.new')}
      >
        <header className={styles.sheetHead}>
          <AgentAvatar label={label || '?'} prefs={{ emoji, color }} size={34} />
          <span className={styles.sheetTitle}>
            {editing ? t('hermesAgents.edit') : t('hermesAgents.new')}
          </span>
          <button
            type="button"
            className={styles.iconAction}
            onClick={onClose}
            aria-label={t('hermesAgents.close')}
          >
            <X size={14} />
          </button>
        </header>
        <label className={styles.sheetField}>
          <span>{t('hermesAgents.name')}</span>
          <input
            className={styles.hostInput}
            value={label}
            autoFocus
            maxLength={40}
            placeholder={t('hermesAgents.namePlaceholder')}
            onChange={(event) => setLabel(event.target.value)}
          />
          {!editing && name ? (
            <span className={clash ? styles.setupError : styles.motorNote}>
              {clash ? t('hermesAgents.taken', { name }) : t('hermesAgents.profileName', { name })}
            </span>
          ) : null}
        </label>
        {editing?.name !== 'default' ? (
          <>
            <label className={styles.sheetField}>
              <span>{t('hermesAgents.description')}</span>
              <input
                className={styles.hostInput}
                value={description}
                maxLength={240}
                placeholder={t('hermesAgents.descriptionPlaceholder')}
                onChange={(event) => setDescription(event.target.value)}
              />
            </label>
            <label className={styles.sheetField}>
              <span>{t('hermesAgents.instructions')}</span>
              <textarea
                className={styles.sheetText}
                value={instructions}
                rows={6}
                disabled={!loadedInstructions}
                placeholder={
                  editing
                    ? t('hermesAgents.instructionsKeep')
                    : t('hermesAgents.instructionsPlaceholder')
                }
                onChange={(event) => setInstructions(event.target.value)}
              />
            </label>
          </>
        ) : null}
        <div className={styles.sheetLook}>
          <label className={styles.sheetField}>
            <span>{t('hermesAgents.emoji')}</span>
            <input
              className={`${styles.hostInput} ${styles.emojiInput}`}
              value={emoji}
              maxLength={4}
              placeholder="🔎"
              onChange={(event) => setEmoji(event.target.value)}
            />
          </label>
          <div className={styles.sheetField}>
            <span>{t('hermesAgents.color')}</span>
            <div className={styles.swatches}>
              {GROUP_COLORS.map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  className={styles.swatch}
                  data-on={swatch === color}
                  style={{ background: swatch }}
                  onClick={() => setColor(swatch)}
                  aria-label={swatch}
                />
              ))}
            </div>
          </div>
        </div>
        {!editing ? <p className={styles.motorNote}>{t('hermesAgents.cloneNote')}</p> : null}
        {state.error ? <p className={styles.setupError}>{state.error}</p> : null}
        <footer className={styles.sheetFoot}>
          <button type="button" className={styles.action} onClick={onClose}>
            {t('hermesAgents.cancel')}
          </button>
          <button type="submit" className={styles.primary} disabled={!canSave}>
            {state.busy ? <Loader2 size={13} className={styles.spin} /> : null}
            {editing ? t('hermesAgents.save') : t('hermesAgents.create')}
          </button>
        </footer>
      </form>
    </div>
  )
}

/** Deletes an agent on Hermes and forgets its chat and look here. */
export async function deleteAgent(host: string | undefined, name: string): Promise<void> {
  await hermesProfileDelete(host, name)
  await useClaudeChatStore.getState().dispose(hermesAgentChatId(name))
  const { hermesAgents, hermesActiveAgent } = useProjectsStore.getState().preferences
  const rest = { ...hermesAgents }
  delete rest[name]
  useProjectsStore.getState().setPreferences({
    hermesAgents: rest,
    ...(hermesActiveAgent === name ? { hermesActiveAgent: 'default' } : {}),
  })
}
