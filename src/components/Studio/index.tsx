import {
  Check,
  CircleAlert,
  Clapperboard,
  FolderOpen,
  FolderPlus,
  Minus,
  Plus,
  RefreshCw,
  Send,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import { pickDirectory } from '../../lib/dialog'
import { useT } from '../../lib/i18n'
import { useMediaSrc } from '../../lib/media'
import {
  EMPTY_CLIP_REVIEW,
  framesToSeconds,
  PHASE_LABEL,
  profileChecks,
  reviewMessage,
  type StudioCheck,
  type StudioClip,
  studioPhase,
} from '../../lib/studio'
import { openInFileExplorer } from '../../lib/tauri'
import { type StudioProbe, studioProbe, studioWaveform } from '../../lib/tauri/studio'
import { useProjectsStore } from '../../stores/projectsStore'
import { useStudioStore } from '../../stores/studioStore'
import { useUiStore } from '../../stores/uiStore'
import { StateNotice } from '../ui/StateNotice'
import styles from './Studio.module.css'

function statusTone(status: string): 'ok' | 'warn' | 'fail' {
  if (status === 'APPROVED') return 'ok'
  if (status === 'REJECTED' || status === 'DUPLICATE') return 'fail'
  return 'warn'
}

function CheckRow({ check }: { check: StudioCheck }) {
  const t = useT()
  const Icon = check.state === 'ok' ? Check : check.state === 'fail' ? X : CircleAlert
  return (
    <li className={styles.check} data-state={check.state}>
      <Icon size={13} />
      <span>{t(check.key, check.params)}</span>
    </li>
  )
}

function Waveform({ runDir, media }: { runDir: string; media: string }) {
  const [png, setPng] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    setPng(null)
    setFailed(false)
    studioWaveform(runDir, media)
      .then((path) => live && setPng(path))
      .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [runDir, media])
  const src = useMediaSrc(png, runDir)
  if (failed) return null
  // The PNG is white on transparent; as a mask it takes the theme's color.
  return src ? (
    <div
      className={styles.wave}
      style={{ WebkitMaskImage: `url("${src}")`, maskImage: `url("${src}")` }}
      role="img"
      aria-hidden
    />
  ) : (
    <div className={styles.wavePlaceholder} />
  )
}

function Player({ runDir, clip }: { runDir: string; clip: StudioClip }) {
  const t = useT()
  const [source, setSource] = useState<'final' | 'cut'>(clip.finalVideo ? 'final' : 'cut')
  useEffect(() => setSource(clip.finalVideo ? 'final' : 'cut'), [clip.id, clip.finalVideo])
  const path = source === 'final' ? clip.finalVideo : clip.preview
  const src = useMediaSrc(path, runDir)
  return (
    <div className={styles.player}>
      <div className={styles.sourceTabs} role="tablist">
        {(['final', 'cut'] as const).map((kind) => {
          const available = kind === 'final' ? clip.finalVideo : clip.preview
          return (
            <button
              key={kind}
              type="button"
              role="tab"
              aria-selected={source === kind}
              className={styles.sourceTab}
              disabled={!available}
              onClick={() => setSource(kind)}
            >
              {kind === 'final' ? t('studio.sourceFinal') : t('studio.sourceCut')}
            </button>
          )
        })}
      </div>
      <div className={styles.screen} data-vertical={source === 'final'}>
        {src ? (
          <video key={src} className={styles.video} src={src} controls preload="metadata" />
        ) : path ? (
          <StateNotice kind="loading" title={t('studio.loadingVideo')} compact />
        ) : (
          <StateNotice kind="empty" title={t('studio.noVideo')} compact />
        )}
      </div>
      {path ? <Waveform runDir={runDir} media={path} /> : null}
    </div>
  )
}

function TrimControl({
  label,
  frames,
  fps,
  onChange,
}: {
  label: string
  frames: number
  fps: number
  onChange: (frames: number) => void
}) {
  const t = useT()
  const seconds = framesToSeconds(frames, fps)
  return (
    <div className={styles.trim}>
      <span className={styles.trimLabel}>{label}</span>
      <button
        type="button"
        className={styles.iconButton}
        onClick={() => onChange(frames - 1)}
        aria-label={t('studio.frameEarlier')}
      >
        <Minus size={13} />
      </button>
      <span className={styles.trimValue}>
        {t('studio.frames', { count: frames > 0 ? `+${frames}` : String(frames) })}
        {fps > 0 && frames !== 0 ? ` (${seconds > 0 ? '+' : ''}${seconds.toFixed(2)} s)` : ''}
      </span>
      <button
        type="button"
        className={styles.iconButton}
        onClick={() => onChange(frames + 1)}
        aria-label={t('studio.frameLater')}
      >
        <Plus size={13} />
      </button>
    </div>
  )
}

function ClipPanel({
  runDir,
  perfil,
  clip,
}: {
  runDir: string
  perfil: string | null
  clip: StudioClip
}) {
  const t = useT()
  const review = useStudioStore((s) => s.review.clips[clip.id]) ?? EMPTY_CLIP_REVIEW
  const updateClip = useStudioStore((s) => s.updateClip)
  const [probe, setProbe] = useState<StudioProbe | null>(null)
  const media = clip.finalVideo ?? clip.preview
  useEffect(() => {
    let live = true
    setProbe(null)
    if (media)
      void studioProbe(runDir, media)
        .then((p) => live && setProbe(p))
        .catch(() => undefined)
    return () => {
      live = false
    }
  }, [runDir, media])
  const checks = useMemo(() => profileChecks(clip, perfil), [clip, perfil])
  const fps = probe?.fps ?? 0
  return (
    <section className={styles.clipPanel} aria-label={clip.title}>
      <header className={styles.clipHeader}>
        <span className={styles.dot} data-tone={statusTone(clip.status)} />
        <div className={styles.clipIdentity}>
          <span className={styles.clipTitle}>{clip.title}</span>
          <span className={styles.clipMeta}>
            {[
              clip.id,
              clip.status,
              clip.context,
              probe?.duration
                ? `${probe.duration.toFixed(1)} s`
                : clip.durationSeconds
                  ? `~${Math.round(clip.durationSeconds)} s`
                  : null,
              probe?.fps ? `${probe.fps.toFixed(2)} fps` : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </div>
      </header>
      <Player runDir={runDir} clip={clip} />
      <div className={styles.trims}>
        <TrimControl
          label={t('studio.trimStart')}
          frames={review.trimIn}
          fps={fps}
          onChange={(trimIn) => updateClip(clip.id, { trimIn })}
        />
        <TrimControl
          label={t('studio.trimEnd')}
          frames={review.trimOut}
          fps={fps}
          onChange={(trimOut) => updateClip(clip.id, { trimOut })}
        />
      </div>
      {checks.length > 0 ? (
        <section className={styles.block}>
          <span className={styles.blockTitle}>
            {t('studio.checksTitle', { perfil: perfil ?? 'viral-v1' })}
          </span>
          <ul className={styles.checks}>
            {checks.map((check, index) => (
              <CheckRow key={`${check.key}-${index}`} check={check} />
            ))}
          </ul>
        </section>
      ) : null}
      {clip.hardFails.length + clip.warnings.length + clip.reasons.length > 0 ? (
        <section className={styles.block}>
          <span className={styles.blockTitle}>{t('studio.skillNotes')}</span>
          <ul className={styles.notes}>
            {clip.hardFails.map((text) => (
              <li key={`f-${text}`} data-tone="fail">
                {text}
              </li>
            ))}
            {clip.warnings.map((text) => (
              <li key={`w-${text}`} data-tone="warn">
                {text}
              </li>
            ))}
            {clip.reasons.map((text) => (
              <li key={`r-${text}`}>{text}</li>
            ))}
          </ul>
        </section>
      ) : null}
      {clip.transcript ? (
        <details className={styles.block}>
          <summary className={styles.blockTitle}>{t('studio.transcript')}</summary>
          <p className={styles.transcript}>{clip.transcript}</p>
        </details>
      ) : null}
    </section>
  )
}

function ClipList() {
  const t = useT()
  const clips = useStudioStore((s) => s.clips)
  const selected = useStudioStore((s) => s.selectedClip)
  const reviews = useStudioStore((s) => s.review.clips)
  const selectClip = useStudioStore((s) => s.selectClip)
  const updateClip = useStudioStore((s) => s.updateClip)
  if (clips.length === 0) {
    return <StateNotice kind="empty" title={t('studio.noClips')} hint={t('studio.noClipsHint')} />
  }
  return (
    <ul className={styles.clipList}>
      {clips.map((clip) => {
        const review = reviews[clip.id] ?? EMPTY_CLIP_REVIEW
        const toggle = (decision: 'approve' | 'reject') =>
          updateClip(clip.id, { decision: review.decision === decision ? null : decision })
        return (
          <li
            key={clip.id}
            className={styles.clipRow}
            data-active={clip.id === selected}
            data-decision={review.decision ?? 'none'}
          >
            <button type="button" className={styles.clipPick} onClick={() => selectClip(clip.id)}>
              <span className={styles.dot} data-tone={statusTone(clip.status)} />
              <span className={styles.clipRowText}>
                <span className={styles.clipRowTitle}>{clip.title}</span>
                <span className={styles.clipRowMeta}>
                  {clip.status}
                  {clip.publishability !== null ? ` · ${clip.publishability.toFixed(1)}` : ''}
                </span>
              </span>
            </button>
            <div className={styles.decisions}>
              <button
                type="button"
                className={styles.decision}
                data-kind="approve"
                aria-pressed={review.decision === 'approve'}
                onClick={() => toggle('approve')}
                title={t('studio.approve')}
                aria-label={t('studio.approve')}
              >
                <Check size={13} />
              </button>
              <button
                type="button"
                className={styles.decision}
                data-kind="reject"
                aria-pressed={review.decision === 'reject'}
                onClick={() => toggle('reject')}
                title={t('studio.reject')}
                aria-label={t('studio.reject')}
              >
                <X size={13} />
              </button>
            </div>
            {clip.id === selected ? (
              <input
                className={styles.note}
                value={review.note}
                placeholder={
                  review.decision === 'reject'
                    ? t('studio.rejectReason')
                    : t('studio.notePlaceholder')
                }
                onChange={(event) => updateClip(clip.id, { note: event.target.value })}
              />
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}

export function Studio() {
  const t = useT()
  const folders = useProjectsStore((s) => s.preferences.studioFolders)
  const setPreferences = useProjectsStore((s) => s.setPreferences)
  const runs = useStudioStore((s) => s.runs)
  const loadingRuns = useStudioStore((s) => s.loadingRuns)
  const error = useStudioStore((s) => s.error)
  const detail = useStudioStore((s) => s.detail)
  const clips = useStudioStore((s) => s.clips)
  const selectedClip = useStudioStore((s) => s.selectedClip)
  const review = useStudioStore((s) => s.review)
  const refresh = useStudioStore((s) => s.refresh)
  const open = useStudioStore((s) => s.open)
  const sendToChat = useStudioStore((s) => s.sendToChat)
  const pushToast = useUiStore((s) => s.pushToast)

  useEffect(() => {
    void refresh()
  }, [folders, refresh])

  useEffect(() => {
    if (!detail && runs[0]) void open(runs[0].dir)
  }, [detail, runs, open])

  const addFolder = async () => {
    const picked = await pickDirectory()
    if (!picked) return
    const current = useProjectsStore.getState().preferences.studioFolders ?? []
    if (!current.includes(picked)) setPreferences({ studioFolders: [...current, picked] })
  }

  const message = detail ? reviewMessage(detail, clips, review, t) : null
  const send = async () => {
    if (!message) return
    try {
      await sendToChat(message)
      pushToast({ title: t('studio.title'), body: t('studio.sent') })
    } catch (cause) {
      pushToast({ title: t('studio.title'), body: t('studio.sendError', { error: String(cause) }) })
    }
  }

  if (!folders?.length) {
    return (
      <div className={styles.root}>
        <StateNotice
          kind="empty"
          title={t('studio.noFolderTitle')}
          hint={t('studio.noFolderHint')}
          action={{ label: t('studio.addFolder'), run: () => void addFolder() }}
        />
      </div>
    )
  }

  const clip = clips.find((item) => item.id === selectedClip) ?? null
  const phase = detail ? studioPhase(detail) : null
  return (
    <div className={styles.root}>
      <header className={styles.header}>
        <Clapperboard size={16} className={styles.headerIcon} />
        <div className={styles.identity}>
          <span className={styles.title}>{t('studio.title')}</span>
          <span className={styles.subtitle}>
            {detail
              ? [detail.run.name, phase ? t(PHASE_LABEL[phase]) : null, detail.run.perfil]
                  .filter(Boolean)
                  .join(' · ')
              : t('studio.runsCount', { count: runs.length })}
          </span>
        </div>
        <button
          type="button"
          className={styles.action}
          onClick={() => void refresh()}
          disabled={loadingRuns}
        >
          <RefreshCw size={13} className={loadingRuns ? styles.spin : undefined} />
          {t('studio.refresh')}
        </button>
        <button
          type="button"
          className={styles.iconButton}
          onClick={() => void addFolder()}
          title={t('studio.addFolder')}
          aria-label={t('studio.addFolder')}
        >
          <FolderPlus size={14} />
        </button>
        {detail ? (
          <button
            type="button"
            className={styles.iconButton}
            onClick={() => void openInFileExplorer(detail.run.dir)}
            title={t('studio.openFolder')}
            aria-label={t('studio.openFolder')}
          >
            <FolderOpen size={14} />
          </button>
        ) : null}
      </header>
      {error ? (
        <div className={styles.banner}>
          <StateNotice
            kind="error"
            compact
            title={t('studio.errorTitle')}
            hint={error}
            onRetry={() => void refresh()}
          />
        </div>
      ) : null}
      <div className={styles.body}>
        <aside className={styles.runs} aria-label={t('studio.runs')}>
          {runs.length === 0 && !loadingRuns ? (
            <StateNotice kind="empty" title={t('studio.noRuns')} hint={t('studio.noRunsHint')} />
          ) : null}
          {runs.map((run) => (
            <button
              key={run.dir}
              type="button"
              className={styles.run}
              data-active={detail?.run.dir === run.dir}
              onClick={() => void open(run.dir)}
            >
              <span className={styles.runName}>{run.name}</span>
              <span className={styles.runMeta}>
                {[run.status, run.perfil, run.updatedAt?.slice(0, 10)].filter(Boolean).join(' · ')}
              </span>
            </button>
          ))}
        </aside>
        <main className={styles.stage}>
          {detail && clip ? (
            <ClipPanel runDir={detail.run.dir} perfil={detail.run.perfil} clip={clip} />
          ) : (
            <StateNotice kind="empty" title={t('studio.pickClip')} />
          )}
        </main>
        <aside className={styles.clips} aria-label={t('studio.clips')}>
          <ClipList />
          <footer className={styles.sendBar}>
            <button
              type="button"
              className={styles.send}
              disabled={!message}
              onClick={() => void send()}
            >
              <Send size={13} />
              {t('studio.send')}
            </button>
            <span className={styles.sendHint}>
              {review.sentAt
                ? t('studio.sentAt', { at: new Date(review.sentAt).toLocaleString() })
                : t('studio.sendHint')}
            </span>
          </footer>
        </aside>
      </div>
    </div>
  )
}
