import { describe, expect, it } from 'vitest'

import { getLocale, translate } from './i18n'
import { finalVideoOf, profileChecks, reviewMessage, studioClips, studioPhase } from './studio'
import type { StudioRunDetail } from './tauri/studio'

const t = (key: Parameters<typeof translate>[1], params?: Record<string, string>) =>
  translate(getLocale(), key, params)

const RUN = '/p/Clipper/runs/20261015-175327-ep'

// Shaped like the real run in Clipper/runs (corte-viral 1.0, older output layout).
function detail(overrides: Partial<StudioRunDetail> = {}): StudioRunDetail {
  return {
    run: {
      dir: RUN,
      id: '20261015-175327-ep',
      name: 'ep',
      status: 'finalized',
      perfil: 'viral-v1',
      video: '/p/ep.mp4',
      updatedAt: '2026-10-15T18:37:26-03:00',
      stages: [
        ['prepare', 'complete'],
        ['finalize', 'complete'],
      ],
    },
    manifest: {},
    artifacts: {
      candidates: {
        clips: [
          {
            id: '01-balao-dinheiro',
            title: 'A ideia do balão',
            status: 'APPROVED',
            primary_context: 'historia',
            scores: { hook: 8.2, payoff: 6.1, truthfulness: 9.5 },
            segments: [{ text: 'Imagina que hoje tu acorde' }],
            estimated_final_duration_seconds: 52,
          },
          { id: '03-assessor-investimento', title: 'Assessor', status: 'APPROVED', scores: {} },
        ],
      },
      rejectedClips: {
        clips: [
          {
            id: '01-balao-dinheiro',
            status: 'REBUILD',
            publishability_score: 6.9,
            final_decision_reasons: ['payoff fraco'],
          },
        ],
      },
      qualityReview: {
        reviews: [
          { clip_id: '03-assessor-investimento', decision: 'PASS', warnings: ['37s no piso'] },
        ],
      },
    },
    previews: [
      `${RUN}/preview/01-balao-dinheiro.mp4`,
      `${RUN}/preview/03-assessor-investimento.mp4`,
    ],
    outputs: [
      {
        dir: `${RUN}/output/03-assessor-investimento`,
        context: '',
        slug: '03-assessor-investimento',
        videos: [
          `${RUN}/output/03-assessor-investimento/03-FINAL.mp4`,
          `${RUN}/output/03-assessor-investimento/03-assessor-investimento-vertical.mp4`,
        ],
        captionMap: {
          captions: [
            { start: 0, text: 'mesmo a', highlight: null },
            { start: 1, text: 'pessoa não', highlight: null },
            { start: 3, text: 'concordando comigo', highlight: 'concordando' },
            { start: 4, text: 'são 30', highlight: '30' },
            { start: 7.5, text: 'clientes que não gostam', highlight: 'clientes' },
          ],
        },
      },
    ],
    review: {},
    ...overrides,
  }
}

describe('studio clips', () => {
  it('merges candidates, rejections and the quality review, and finds what to play', () => {
    const clips = studioClips(detail())
    const balao = clips.find((c) => c.id === '01-balao-dinheiro')!
    expect(balao.status).toBe('REBUILD')
    expect(balao.publishability).toBe(6.9)
    expect(balao.reasons).toContain('payoff fraco')
    expect(balao.preview).toBe(`${RUN}/preview/01-balao-dinheiro.mp4`)
    expect(balao.finalVideo).toBeNull()
    expect(balao.transcript).toContain('Imagina')
    const assessor = clips.find((c) => c.id === '03-assessor-investimento')!
    expect(assessor.qualityDecision).toBe('PASS')
    expect(assessor.warnings).toContain('37s no piso')
    expect(assessor.finalVideo).toMatch(/03-FINAL\.mp4$/)
  })

  it('prefers clip-vertical, then a FINAL render', () => {
    const output = (videos: string[]) => ({
      dir: '',
      context: '',
      slug: 'x',
      videos,
      captionMap: null,
    })
    expect(finalVideoOf(output(['/a/clip-clean.mp4', '/a/clip-vertical.mp4']))).toBe(
      '/a/clip-vertical.mp4',
    )
    expect(finalVideoOf(output(['/a/05-captioned.mp4', '/a/05-FINAL.mp4']))).toBe('/a/05-FINAL.mp4')
    expect(finalVideoOf(undefined)).toBeNull()
  })

  it('places the run at its first unpassed gate', () => {
    expect(studioPhase(detail())).toBe('vertical')
    expect(studioPhase(detail({ outputs: [], run: { ...detail().run, stages: [] } }))).toBe('cuts')
    expect(
      studioPhase(
        detail({ outputs: [], previews: [], artifacts: {}, run: { ...detail().run, stages: [] } }),
      ),
    ).toBe('moments')
  })
})

describe('profile checks', () => {
  it('flags low scores, long caption blocks and a highlight on a number', () => {
    const clips = studioClips(detail())
    const balao = profileChecks(
      clips.find((c) => c.id === '01-balao-dinheiro')!,
      'viral-v1',
    )
    const byKey = Object.fromEntries(balao.map((c) => [c.key, c.state]))
    expect(byKey['studio.checkPublishability']).toBe('fail')
    expect(byKey['studio.checkHook']).toBe('ok')
    expect(byKey['studio.checkPayoff']).toBe('warn')
    expect(byKey['studio.checkTruth']).toBe('ok')

    const assessor = profileChecks(
      clips.find((c) => c.id === '03-assessor-investimento')!,
      'viral-v1',
    )
    const states = Object.fromEntries(assessor.map((c) => [c.key, c.state]))
    expect(states['studio.checkWords']).toBe('warn')
    expect(states['studio.checkHighlights']).toBe('warn')
    expect(states['studio.checkHighlightNumber']).toBe('fail')
  })

  it('leaves captions to motion-vox in that profile', () => {
    const clip = studioClips(detail()).find((c) => c.id === '03-assessor-investimento')!
    expect(profileChecks(clip, 'motion-vox').some((c) => c.key === 'studio.checkWords')).toBe(false)
  })
})

describe('review message', () => {
  it('says what was approved, rejected and trimmed, and where the run is', () => {
    const d = detail()
    const text = reviewMessage(
      d,
      studioClips(d),
      {
        clips: {
          '03-assessor-investimento': { decision: 'approve', note: '', trimIn: -3, trimOut: 2 },
          '01-balao-dinheiro': { decision: 'reject', note: 'sem gancho', trimIn: 0, trimOut: 0 },
        },
      },
      t,
    )!
    expect(text).toContain('03-assessor-investimento (Assessor)')
    expect(text).toContain('sem gancho')
    expect(text).toContain('-3')
    expect(text).toContain('+2')
    expect(text).toContain(RUN)
  })

  it('has nothing to send for an untouched review', () => {
    expect(reviewMessage(detail(), [], { clips: {} }, t)).toBeNull()
    expect(
      reviewMessage(
        detail(),
        [],
        { clips: { x: { decision: null, note: ' ', trimIn: 0, trimOut: 0 } } },
        t,
      ),
    ).toBeNull()
  })
})
