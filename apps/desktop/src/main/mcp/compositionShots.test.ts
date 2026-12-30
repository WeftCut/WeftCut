import { describe, expect, it } from 'vitest'
import { bestSegmentText, compositionShots, sheetCells, shotDurations } from './compositionShots'
import { blankProject, type Layer, type LayerParams } from '../state/model'
import { uuidV7Gen } from '../state/ids'

const S = 1_000_000

function setup(durationS = 20) {
  const idGen = uuidV7Gen()
  const p = blankProject(idGen, 'shots')
  const comp = p.compositions[p.root_id]!
  comp.duration_us = durationS * S
  const [lower, upper] = comp.tracks
  const put = (track: typeof lower, params: Partial<LayerParams> & { kind: string }, t0: number, t1: number): Layer => {
    const l = { id: idGen(), label: null, t_start_us: t0 * S, t_end_us: t1 * S, enabled: true, locked: false, metadata: {}, params: { graphic_role: null, ...params } as LayerParams, effects: [] } as Layer
    track!.layers.push(l)
    return l
  }
  const clip = (media: string, srcIn: number, srcOut: number) => ({ kind: 'VideoClip' as const, media, src_in_us: srcIn * S, src_out_us: srcOut * S })
  return { p, comp, lower: lower!, upper: upper!, put, clip }
}

const view = (shots: ReturnType<typeof compositionShots>) => shots.map((s) => [s.kind, s.t_start_us / S, s.t_end_us / S, s.source_shot ?? null])

describe('compositionShots', () => {
  it('cuts where the clip on top changes and where its source changes shot', () => {
    const { p, lower, put, clip } = setup(10)
    put(lower, clip('a', 0, 4), 0, 4)
    put(lower, clip('b', 10, 16), 4, 10)
    // b's source cuts at 13 s: timeline 4 + (13 - 10) = 7 s.
    const shots = compositionShots(p, p.root_id, (m) => (m === 'b' ? [{ src_start_us: 0, src_end_us: 13 * S }, { src_start_us: 13 * S, src_end_us: 30 * S }] : null))
    expect(view(shots)).toEqual([['video', 0, 4, null], ['video', 4, 7, 0], ['video', 7, 10, 1]])
    expect(shots[1]).toMatchObject({ media_id: 'b', src_start_us: 10 * S, src_end_us: 13 * S, duration_us: 3 * S, index: 1 })
  })

  it('shows the upper track over the lower one, and the lower again after a cutaway', () => {
    const { p, lower, upper, put, clip } = setup(10)
    const talk = put(lower, clip('a', 0, 10), 0, 10)
    const cutaway = put(upper, clip('b', 0, 3), 3, 6)
    const shots = compositionShots(p, p.root_id, () => null)
    expect(shots.map((s) => [s.layer_id, s.t_start_us / S, s.t_end_us / S])).toEqual([[talk.id, 0, 3], [cutaway.id, 3, 6], [talk.id, 6, 10]])
    // The return to the speaker picks up the source where it now is.
    expect(shots[2]!.src_start_us).toBe(6 * S)
  })

  it('reads text, Motifs and tagged graphics as overlays, not shots', () => {
    const { p, lower, upper, put, clip } = setup(6)
    put(lower, clip('a', 0, 6), 0, 6)
    put(upper, { kind: 'Text' }, 1, 2)
    put(upper, { kind: 'Motif' }, 2, 3)
    put(upper, { kind: 'ImageOverlay', media: 'logo', graphic_role: 'logo' }, 3, 4)
    expect(view(compositionShots(p, p.root_id, () => null))).toEqual([['video', 0, 6, null]])
  })

  it('names an untagged still, a Group and the gaps between them', () => {
    const { p, lower, put } = setup(10)
    put(lower, { kind: 'ImageOverlay', media: 'photo' }, 1, 3)
    put(lower, { kind: 'CompositionRef', composition: 'g', src_in_us: 0, src_out_us: 4 * S }, 3, 7)
    const shots = compositionShots(p, p.root_id, () => null)
    expect(view(shots)).toEqual([['gap', 0, 1, null], ['image', 1, 3, null], ['group', 3, 7, null], ['gap', 7, 10, null]])
    expect(sheetCells(shots[1]!)).toEqual([{ media_id: 'photo', src_us: 0, label: '#1 1.00s +2.00s' }])
    expect(sheetCells(shots[2]!)).toEqual([])
  })

  it('keeps a split that plays on as one shot, and cuts a jump inside one source', () => {
    const { p, lower, put, clip } = setup(9)
    put(lower, clip('a', 0, 3), 0, 3)
    put(lower, clip('a', 3, 6), 3, 6)
    put(lower, clip('a', 20, 23), 6, 9)
    expect(view(compositionShots(p, p.root_id, () => null))).toEqual([['video', 0, 6, null], ['video', 6, 9, null]])
  })

  it('maps a retimed clip\'s source shots through its rate', () => {
    const { p, lower, put, clip } = setup(4)
    // Twice as fast: source 0..8 s plays over timeline 0..4 s.
    put(lower, { ...clip('a', 0, 8), time_map: { kind: 'Affine' as const, rate: { num: 2, den: 1 } } }, 0, 4)
    const shots = compositionShots(p, p.root_id, () => [{ src_start_us: 0, src_end_us: 6 * S }, { src_start_us: 6 * S, src_end_us: 8 * S }])
    expect(view(shots)).toEqual([['video', 0, 3, 0], ['video', 3, 4, 1]])
  })

  it('leaves out disabled layers and hidden tracks', () => {
    const { p, lower, upper, put, clip } = setup(4)
    put(lower, clip('a', 0, 4), 0, 4)
    put(upper, clip('b', 0, 4), 1, 2).enabled = false
    put(upper, clip('c', 0, 4), 2, 3)
    upper.enabled = false
    expect(view(compositionShots(p, p.root_id, () => null))).toEqual([['video', 0, 4, null]])
  })
})

describe('shotDurations', () => {
  it('spreads by nearest rank, as the Rust twin does', () => {
    expect(shotDurations([])).toBeNull()
    expect(shotDurations([4, 1, 3, 2])).toEqual({ count: 4, total_us: 10, min_us: 1, median_us: 2, mean_us: 2, p90_us: 4, max_us: 4 })
    const ten = shotDurations(Array.from({ length: 10 }, (_, i) => i + 1))!
    expect([ten.median_us, ten.p90_us]).toEqual([5, 9])
  })
})

describe('bestSegmentText', () => {
  it('takes the segment overlapping the window most', () => {
    const segs = [{ src_start_us: 0, src_end_us: 4, text: 'wide street' }, { src_start_us: 4, src_end_us: 10, text: ' close on hands ' }, { src_start_us: 3, src_end_us: 9, text: '' }]
    expect(bestSegmentText(segs, 3, 8)).toBe('close on hands')
    expect(bestSegmentText(segs, 20, 30)).toBeNull()
  })
})

describe('sheetCells', () => {
  it('draws a short shot once and a long one every 4 s, labelled in timeline time', () => {
    const short = { index: 3, t_start_us: 12_400_000, t_end_us: 15_100_000, duration_us: 2_700_000, kind: 'video' as const, media_id: 'm', src_start_us: 0, src_end_us: 2_700_000 }
    expect(sheetCells(short)).toEqual([{ media_id: 'm', src_us: 1_350_000, label: '#3 12.40s +2.70s' }])
    // 12 s of timeline playing 24 s of source (twice as fast): three cells.
    const long = { index: 0, t_start_us: 0, t_end_us: 12 * S, duration_us: 12 * S, kind: 'video' as const, media_id: 'm', src_start_us: 0, src_end_us: 24 * S }
    expect(sheetCells(long)).toEqual([
      { media_id: 'm', src_us: 4 * S, label: '#0 0.00s +12.00s' },
      { media_id: 'm', src_us: 12 * S, label: '#0 6.00s' },
      { media_id: 'm', src_us: 20 * S, label: '#0 10.00s' },
    ])
  })
})
