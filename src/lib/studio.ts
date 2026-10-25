/**
 * Studio: what the review screen shows for a corte-viral run, and the message that takes the
 * person's decisions back to the chat. Pure, so the rules are testable without Tauri.
 */

import type { MessageKey } from './i18n'
import type { StudioOutput, StudioRunDetail } from './tauri/studio'

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const strings = (value: unknown): string[] =>
  list(value).filter((item): item is string => typeof item === 'string')

export type StudioDecision = 'approve' | 'reject' | null

/** Where in the corte-viral flow a run is waiting, from its manifest stages. */
export type StudioPhase = 'moments' | 'cuts' | 'vertical' | 'delivery'

export type StudioClip = {
  id: string
  title: string
  /** APPROVED, REBUILD, WEAK, … from the skill; the final word when the run has finalized. */
  status: string
  context: string
  profile: string
  publishability: number | null
  scores: Record<string, number>
  reasons: string[]
  warnings: string[]
  hardFails: string[]
  qualityDecision: string | null
  durationSeconds: number | null
  /** Text of the source segments, for reading the clip without playing it. */
  transcript: string
  preview: string | null
  /** The video to publish: the vertical with captions when the run rendered one. */
  finalVideo: string | null
  captionMap: unknown
}

export type StudioClipReview = {
  decision: StudioDecision
  note: string
  /** Frames to move the start and the end by (negative = earlier). */
  trimIn: number
  trimOut: number
}

export type StudioReview = {
  clips: Record<string, StudioClipReview>
  sentAt?: string
}

export const EMPTY_CLIP_REVIEW: StudioClipReview = {
  decision: null,
  note: '',
  trimIn: 0,
  trimOut: 0,
}

function stem(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path
  return name.replace(/\.[^.]+$/, '')
}

function clipsOf(detail: StudioRunDetail, key: string): Json[] {
  const artifact = detail.artifacts[key]
  return isObject(artifact) ? list(artifact.clips).filter(isObject) : []
}

/** The output folder of a clip: same slug, or a slug that starts with the clip id. */
function outputOf(outputs: StudioOutput[], id: string): StudioOutput | undefined {
  return (
    outputs.find((output) => output.slug === id) ??
    outputs.find((output) => output.slug.startsWith(`${id}-`) || id.startsWith(output.slug))
  )
}

/** Prefers the published vertical: clip-vertical, then a FINAL render, then anything vertical. */
export function finalVideoOf(output: StudioOutput | undefined): string | null {
  if (!output) return null
  const videos = output.videos
  return (
    videos.find((video) => /clip-vertical\.mp4$/i.test(video)) ??
    videos.find((video) => /final/i.test(stem(video))) ??
    videos.find((video) => /vertical|captioned/i.test(stem(video))) ??
    videos[0] ??
    null
  )
}

/** Every clip the run considered, with the skill's verdict and what can be played. */
export function studioClips(detail: StudioRunDetail): StudioClip[] {
  const byId = new Map<string, Json>()
  // Later artifacts carry the final word: candidates, then rejected, then final.
  for (const key of ['candidates', 'rejectedClips', 'finalClips']) {
    for (const clip of clipsOf(detail, key)) {
      const id = str(clip.id)
      if (id) byId.set(id, { ...byId.get(id), ...clip })
    }
  }
  const quality = new Map<string, Json>()
  const review = detail.artifacts.qualityReview
  if (isObject(review)) {
    for (const item of list(review.reviews).filter(isObject)) {
      quality.set(str(item.clip_id), item)
    }
  }
  return [...byId.values()].map((clip) => {
    const id = str(clip.id)
    const output = outputOf(detail.outputs, id)
    const scores: Record<string, number> = {}
    if (isObject(clip.scores)) {
      for (const [key, value] of Object.entries(clip.scores)) {
        const n = num(value)
        if (n !== null) scores[key] = n
      }
    }
    const qa = quality.get(id)
    return {
      id,
      title: str(clip.title) || id,
      status: str(clip.status) || 'UNKNOWN',
      context: str(clip.primary_context),
      profile: str(clip.profile),
      publishability: num(clip.publishability_score),
      scores,
      reasons: [...strings(clip.final_decision_reasons), ...strings(qa?.reasons)],
      warnings: [...strings(clip.warnings), ...strings(qa?.warnings)],
      hardFails: [...strings(clip.hard_fails), ...strings(qa?.hard_fails)],
      qualityDecision: str(qa?.decision) || null,
      durationSeconds: num(clip.estimated_final_duration_seconds),
      transcript: list(clip.segments)
        .filter(isObject)
        .map((segment) => str(segment.text))
        .filter(Boolean)
        .join(' '),
      preview: detail.previews.find((path) => stem(path) === id) ?? null,
      finalVideo: finalVideoOf(output),
      captionMap: output?.captionMap ?? null,
    }
  })
}

/** The first corte-viral gate the run has not passed. */
export function studioPhase(detail: StudioRunDetail): StudioPhase {
  const done = new Set(
    detail.run.stages.filter(([, status]) => status === 'complete').map(([name]) => name),
  )
  if (done.has('verify') || done.has('verify_output') || detail.artifacts.verification) {
    return 'delivery'
  }
  if (done.has('render') || done.has('finalize') || detail.outputs.length > 0) return 'vertical'
  if (detail.previews.length > 0 || detail.artifacts.candidates) return 'cuts'
  return 'moments'
}

export const PHASE_LABEL: Record<StudioPhase, MessageKey> = {
  moments: 'studio.phaseMoments',
  cuts: 'studio.phaseCuts',
  vertical: 'studio.phaseVertical',
  delivery: 'studio.phaseDelivery',
}

export type StudioCheck = {
  key: MessageKey
  params?: Record<string, string>
  state: 'ok' | 'warn' | 'fail'
}

/** Thresholds from the skill's config/default.yaml and the vault's padrão viral v1. */
export const VIRAL_V1 = {
  publishability: 7.5,
  critical: 7.0,
  truthfulness: 9.0,
  highlightMin: 2.6,
  highlightMax: 4.3,
  maxWords: 3,
}

type CaptionBlock = { start: number; text: string; highlight: string | null }

function captionBlocks(captionMap: unknown): CaptionBlock[] {
  if (!isObject(captionMap)) return []
  return list(captionMap.captions)
    .filter(isObject)
    .map((caption) => ({
      start: num(caption.start) ?? 0,
      text: str(caption.text),
      highlight: str(caption.highlight) || null,
    }))
}

const fixed = (value: number) => value.toFixed(1)

/** Checks a clip against its run's style profile, from the data the run already has. */
export function profileChecks(clip: StudioClip, perfil: string | null): StudioCheck[] {
  const checks: StudioCheck[] = []
  if (clip.publishability !== null) {
    checks.push({
      key: 'studio.checkPublishability',
      params: { value: fixed(clip.publishability), min: fixed(VIRAL_V1.publishability) },
      state: clip.publishability >= VIRAL_V1.publishability ? 'ok' : 'fail',
    })
  }
  for (const [score, key] of [
    ['hook', 'studio.checkHook'],
    ['payoff', 'studio.checkPayoff'],
  ] as const) {
    const value = clip.scores[score]
    if (value === undefined) continue
    checks.push({
      key,
      params: { value: fixed(value), min: fixed(VIRAL_V1.critical) },
      state: value >= VIRAL_V1.critical ? 'ok' : 'warn',
    })
  }
  const truth = clip.scores.truthfulness
  if (truth !== undefined) {
    checks.push({
      key: 'studio.checkTruth',
      params: { value: fixed(truth), min: fixed(VIRAL_V1.truthfulness) },
      state: truth >= VIRAL_V1.truthfulness ? 'ok' : 'fail',
    })
  }
  if (clip.hardFails.length > 0) {
    checks.push({
      key: 'studio.checkHardFails',
      params: { count: String(clip.hardFails.length) },
      state: 'fail',
    })
  }
  if (perfil !== 'motion-vox') {
    const blocks = captionBlocks(clip.captionMap)
    if (blocks.length > 0) {
      const long = blocks.filter((block) => block.text.split(/\s+/).length > VIRAL_V1.maxWords)
      checks.push({
        key: 'studio.checkWords',
        params: { count: String(long.length), max: String(VIRAL_V1.maxWords) },
        state: long.length === 0 ? 'ok' : 'warn',
      })
      const times = blocks.filter((block) => block.highlight).map((block) => block.start)
      const gaps = times.slice(1).map((t, i) => t - times[i])
      const tooClose = gaps.filter((gap) => gap < VIRAL_V1.highlightMin).length
      const numbers = blocks.filter((block) => block.highlight && /\d/.test(block.highlight)).length
      checks.push({
        key: 'studio.checkHighlights',
        params: {
          count: String(times.length),
          min: fixed(VIRAL_V1.highlightMin),
          max: fixed(VIRAL_V1.highlightMax),
        },
        state: times.length === 0 || tooClose > 0 ? 'warn' : 'ok',
      })
      if (numbers > 0) {
        checks.push({
          key: 'studio.checkHighlightNumber',
          params: { count: String(numbers) },
          state: 'fail',
        })
      }
    } else if (clip.finalVideo) {
      checks.push({ key: 'studio.checkNoCaptionMap', state: 'warn' })
    }
  }
  return checks
}

/** Seconds to whole frames at the clip's rate, for the trim display. */
export function framesToSeconds(frames: number, fps: number): number {
  return fps > 0 ? frames / fps : 0
}

type Translate = (key: MessageKey, params?: Record<string, string>) => string

/** What the chat receives when the person sends a review: plain text the skill can act on. */
export function reviewMessage(
  detail: StudioRunDetail,
  clips: StudioClip[],
  review: StudioReview,
  t: Translate,
): string | null {
  const titles = new Map(clips.map((clip) => [clip.id, clip.title]))
  const entries = Object.entries(review.clips).filter(
    ([, item]) => item.decision || item.note.trim() || item.trimIn || item.trimOut,
  )
  if (entries.length === 0) return null
  const name = (id: string) => `${id} (${titles.get(id) ?? id})`
  const approved = entries.filter(([, item]) => item.decision === 'approve')
  const rejected = entries.filter(([, item]) => item.decision === 'reject')
  const trims = entries.filter(([, item]) => item.trimIn || item.trimOut)
  const notes = entries.filter(([, item]) => item.note.trim() && item.decision !== 'reject')
  const signed = (frames: number) => (frames > 0 ? `+${frames}` : String(frames))
  const lines = [
    t('studio.msgHeader', {
      run: detail.run.id,
      name: detail.run.name,
      perfil: detail.run.perfil ?? 'viral-v1',
    }),
  ]
  if (approved.length) {
    lines.push(t('studio.msgApproved', { clips: approved.map(([id]) => name(id)).join(', ') }))
  }
  for (const [id, item] of rejected) {
    lines.push(
      t('studio.msgRejected', {
        clip: name(id),
        reason: item.note.trim() || t('studio.msgNoReason'),
      }),
    )
  }
  for (const [id, item] of trims) {
    lines.push(
      t('studio.msgTrim', {
        clip: name(id),
        start: signed(item.trimIn),
        end: signed(item.trimOut),
      }),
    )
  }
  for (const [id, item] of notes) {
    lines.push(t('studio.msgNote', { clip: name(id), note: item.note.trim() }))
  }
  lines.push(t('studio.msgFooter', { dir: detail.run.dir }))
  return lines.join('\n')
}
