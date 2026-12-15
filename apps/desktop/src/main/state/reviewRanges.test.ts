import { describe, expect, it } from 'vitest'
import { produce } from 'immer'
import { diffRanges, markStructure, placeRanges, recordPlayback, replay } from './playbackComparison'
import { diffProjects } from './reviewDiff'
import { blankProject, rootComposition, type AudioParams, type Layer, type MediaItem, type Project } from './model'
import { seededGen } from './ids'
import { applyAddGroupLayer, applyAddLayer, applyAddTrack, colorParams, textParamsDefault } from './mutations/add'
import { audioParams, imageOverlayParams, mediaItemTemplate, videoClipParams } from './mutations/media'
import { motifLayerParams } from './mutations/motif'
import { applyAddTransition, applyRemoveTransition } from './mutations/transitions'
import { applyGroupsCreate } from './mutations/groups'
import { applySplitLayer } from './mutations/split'
import { applyRippleDeletePart } from './mutations/ripple'
import { applyLinksCreate } from './mutations/links'
import { rangeCauses, type ChangedRange } from '../../shared/review'
import { TEXT_ANIM_US } from '../../shared/textAnimation'

const VIDEO = '00000000-0000-0000-0000-0000000000aa'
const MUSIC = '00000000-0000-0000-0000-0000000000bb'
const S = 1_000_000

/** Picture A B C at [0,2) [2,4) [4,6) s from three stretches of one file, and
 *  a music bed under all of it. */
function setup() {
  const ids = seededGen()
  const p = blankProject(ids, 'ranges')
  p.media_pool[VIDEO] = mediaItemTemplate(VIDEO, 'Video', 60 * S)
  p.media_pool[MUSIC] = mediaItemTemplate(MUSIC, 'Audio', 60 * S)
  const root = rootComposition(p)
  const picture = root.tracks[0]!.id
  const music = applyAddTrack(p, ids, 'Music')
  const a = applyAddLayer(p, ids, picture, videoClipParams(VIDEO, 0, 2 * S), 0, 2 * S)
  const b = applyAddLayer(p, ids, picture, videoClipParams(VIDEO, 10 * S, 12 * S), 2 * S, 4 * S)
  const c = applyAddLayer(p, ids, picture, videoClipParams(VIDEO, 20 * S, 22 * S), 4 * S, 6 * S)
  const bed = applyAddLayer(p, ids, music, audioParams(MUSIC, 0, 6 * S), 0, 6 * S)
  return { p, ids, picture, music, a, b, c, bed, root: p.root_id }
}

/** `setup` with a fourth clip D at [6,8) s and the bed under all four. */
function setupD() {
  const s = setup()
  const d = applyAddLayer(s.p, s.ids, s.picture, videoClipParams(VIDEO, 30 * S, 32 * S), 6 * S, 8 * S)
  const bed = layer(s.p, s.bed); bed.t_end_us = 8 * S; (bed.params as AudioParams).src_out_us = 8 * S
  return { ...s, d }
}

const layer = (d: Project, id: string): Layer => {
  for (const c of Object.values(d.compositions)) for (const t of c.tracks) for (const l of t.layers) if (l.id === id) return l
  throw new Error(`no layer ${id}`)
}
const remove = (d: Project, id: string) => {
  for (const c of Object.values(d.compositions)) for (const t of c.tracks) t.layers = t.layers.filter(l => l.id !== id)
}
const shift = (d: Project, id: string, by: number) => { const l = layer(d, id); l.t_start_us += by; l.t_end_us += by }
/** Cut the music bed at `at` and close it up: its stretch from `from` on
 *  plays from `at`, as a ripple across every track leaves it. */
const closeBed = (d: Project, s: ReturnType<typeof setup>, at: number, from: number) => {
  const bed = layer(d, s.bed), params = bed.params as AudioParams
  const end = params.src_out_us
  bed.t_end_us = at; params.src_out_us = at
  rootComposition(d).tracks.find(t => t.id === s.music)!.layers.push({ ...bed, id: 'bed-tail', t_start_us: at, t_end_us: at + end - from, params: { ...params, src_in_us: from, src_out_us: end } })
}

const ranges = (before: Project, after: Project): ChangedRange[] => diffRanges(before, after, diffProjects(before, after))
const brief = (rs: readonly ChangedRange[]) => rs.map(r => [r.class, r.t_start_us / S, r.t_end_us / S, r.before_start_us / S, r.before_end_us / S])

describe('diffRanges', () => {
  it('finds nothing where nothing changed, or only a label', () => {
    const s = setup()
    expect(ranges(s.p, s.p)).toEqual([])
    expect(ranges(s.p, produce(s.p, d => { layer(d, s.b).label = 'Interview' }))).toEqual([])
  })

  it('reads a ripple delete across every track as one cut point, the tail unchanged', () => {
    const s = setup()
    const after = produce(s.p, d => {
      remove(d, s.b); shift(d, s.c, -2 * S)
      // The music closes up with the picture: its later stretch is a new clip.
      closeBed(d, s, 2 * S, 4 * S)
    })
    expect(brief(ranges(s.p, after))).toEqual([['removed', 2, 2, 2, 4]])
  })

  it('reads a picture rippled without its music as out of sync over the whole tail', () => {
    const s = setup()
    const after = produce(s.p, d => { remove(d, s.b); shift(d, s.c, -2 * S) })
    const rs = ranges(s.p, after)
    // From the cut on, what plays pairs the picture with music two seconds
    // later than before: one range to the end, its offset stated.
    expect(brief(rs)).toEqual([['modified', 2, 6, 2, 6]])
    expect(rs[0]!.sync_offset_us).toBe(2 * S)
  })

  describe('sync', () => {
    /** Ripple-delete B from `setupD`: the picture closes up, the bed stays. */
    const rippleB = (d: Project, s: ReturnType<typeof setupD>) => { remove(d, s.b); shift(d, s.c, -2 * S); shift(d, s.d, -2 * S) }
    const sync = (rs: readonly ChangedRange[]) =>
      rs.map(r => [r.t_start_us / S, r.t_end_us / S, r.only, r.sync_offset_us, r.sound_lag_us, r.sound_role, r.sync_bound])

    it('reads a bed under a rippled hole as only out of sync, the music late against the picture', () => {
      const s = setupD()
      const rs = ranges(s.p, produce(s.p, d => rippleB(d, s)))
      // The removed clip's hole is the range's onset; everything after it
      // is the same picture and the same music, two seconds apart.
      expect(brief(rs)).toEqual([['modified', 2, 8, 2, 8]])
      expect(sync(rs)).toEqual([[2, 8, 'sync', 2 * S, 2 * S, 'music', undefined]])
    })

    it('says which kind plays apart when it is one kind, and only then', () => {
      const s = setupD()
      // The bed becomes a B-roll over all four clips: picture against picture.
      const broll = produce(s.p, d => { layer(d, s.bed).params = videoClipParams(VIDEO, 40 * S, 48 * S) })
      const pictures = ranges(broll, produce(broll, d => rippleB(d, s)))
      expect(sync(pictures)).toEqual([[2, 8, 'sync', 2 * S, undefined, undefined, undefined]])
      expect(pictures[0]!.sync_between).toBe('picture')
      // Picture against the music bed names neither kind alone.
      expect(ranges(s.p, produce(s.p, d => rippleB(d, s)))[0]!.sync_between).toBeUndefined()
    })

    it('marks the sync bound when linked layers play apart', () => {
      const s = setupD()
      applyLinksCreate(s.p, s.ids, [s.c, s.d, s.bed], false)
      const rs = ranges(s.p, produce(s.p, d => rippleB(d, s)))
      expect(sync(rs)).toEqual([[2, 8, 'sync', 2 * S, 2 * S, 'music', true]])
    })

    it('marks the sync bound when dialogue plays apart from the picture', () => {
      const s = setupD()
      ;(layer(s.p, s.bed).params as AudioParams).role = 'dialogue'
      const rs = ranges(s.p, produce(s.p, d => rippleB(d, s)))
      expect(sync(rs)).toEqual([[2, 8, 'sync', 2 * S, 2 * S, 'dialogue', true]])
    })

    it('keeps the offset but not sync-only where something also plays differently', () => {
      const s = setupD()
      const after = produce(s.p, d => {
        rippleB(d, s)
        ;(layer(d, s.c).params as { opacity: unknown }).opacity = { mode: 'Static', value: 0.5 }
      })
      // The dimmed C plays at 2-4 s now and played at 4-6 s: only past both
      // is the stretch the same content out of sync.
      expect(ranges(s.p, after).map(r => [r.t_start_us / S, r.t_end_us / S, r.only, r.sync_offset_us]))
        .toEqual([[2, 6, undefined, 2 * S], [6, 8, 'sync', 2 * S]])
    })

    it('reads content removed further into the stretch as more than out of sync', () => {
      const s = setupD()
      const titles = applyAddTrack(s.p, s.ids, 'Titles')
      applyAddLayer(s.p, s.ids, titles, colorParams({ r: 1, g: 2, b: 3, a: 255 }, 64, 64), 5 * S, 6 * S)
      const title = rootComposition(s.p).tracks.find(t => t.id === titles)!.layers[0]!.id
      const rs = ranges(s.p, produce(s.p, d => { rippleB(d, s); remove(d, title) }))
      // The hole at the onset is the cut the stretch starts at; the title
      // gone at 5 s is a removal of its own.
      expect(rs.map(r => [r.t_start_us / S, r.t_end_us / S, r.only])).toEqual([[2, 5, 'sync'], [5, 6, undefined], [6, 8, 'sync']])
    })

    describe('follows content, not layers', () => {
      /** `setupD` with B ripple-deleted: C and D play 2 s early against the bed. */
      const rippledD = () => { const s = setupD(); return { s, after: produce(s.p, d => rippleB(d, s)) } }
      const cut = (p: Project, id: string, at: number) => produce(p, d => { applySplitLayer(d, seededGen(1000), id, at, false) })

      it('stays only out of sync when a clip in the stretch is razor split', () => {
        const { s, after } = rippledD()
        const whole = sync(ranges(s.p, after))
        expect(whole).toEqual([[2, 8, 'sync', 2 * S, 2 * S, 'music', undefined]])
        // The picture cut, then the bed: each half plays what its clip did.
        expect(sync(ranges(s.p, cut(after, s.d, 5 * S)))).toEqual(whole)
        expect(sync(ranges(s.p, cut(after, s.bed, 5 * S)))).toEqual(whole)
      })

      it('stays only out of sync when a title that moved with the picture is razor split', () => {
        const s = setupD()
        const title = applyAddLayer(s.p, s.ids, applyAddTrack(s.p, s.ids, 'Titles'), colorParams({ r: 1, g: 2, b: 3, a: 255 }, 64, 64), 4 * S, 8 * S)
        const after = produce(s.p, d => { rippleB(d, s); shift(d, title, -2 * S) })
        const whole = sync(ranges(s.p, after))
        expect(whole.map(r => r[2])).toEqual(['sync'])
        expect(sync(ranges(s.p, cut(after, title, 4 * S)))).toEqual(whole)
      })

      it('reads a title removed past the hole as more than out of sync over the same stretch, wherever a clip beside it is cut', () => {
        const s = setupD()
        const title = applyAddLayer(s.p, s.ids, applyAddTrack(s.p, s.ids, 'Titles'), colorParams({ r: 1, g: 2, b: 3, a: 255 }, 64, 64), 3 * S, 5.5 * S)
        const after = produce(s.p, d => { rippleB(d, s); remove(d, title) })
        // B's hole closes over [2, 4) s, and the title's start went with it;
        // what the title showed past the hole is a removal of its own.
        const whole = ranges(s.p, after).map(r => [r.t_start_us / S, r.t_end_us / S, r.only])
        expect(whole).toEqual([[2, 4, 'sync'], [4, 5.5, undefined], [5.5, 8, 'sync']])
        // C, cut where it plays now, answers for its old place in two pieces.
        expect(ranges(s.p, cut(after, s.c, 3 * S)).map(r => [r.t_start_us / S, r.t_end_us / S, r.only])).toEqual(whole)
      })

      it('reads a clip that moved and lost its tail the same wherever it or its neighbour is cut', () => {
        const s = setupD()
        const after = produce(s.p, d => {
          rippleB(d, s)
          const c = layer(d, s.c)
          c.t_end_us -= S / 2; (c.params as { src_out_us: number }).src_out_us -= S / 2
        })
        const whole = ranges(s.p, after).map(r => [r.class, r.t_start_us / S, r.t_end_us / S, r.only, r.sync_offset_us])
        // C plays 2 s early with half a second less: the picture is out of
        // sync up to the hole its lost tail leaves, and again past it.
        expect(whole).toEqual([['modified', 2, 3.5, 'sync', 2 * S], ['removed', 3.5, 4, 'picture', undefined], ['modified', 4, 8, 'sync', 2 * S]])
        for (const [id, at] of [[s.c, 3 * S], [s.d, 5 * S], [s.bed, 4.5 * S]] as const)
          expect(ranges(s.p, cut(after, id, at)).map(r => [r.class, r.t_start_us / S, r.t_end_us / S, r.only, r.sync_offset_us])).toEqual(whole)
      })

      it('reads a copy laid over its original in the stretch as more than out of sync', () => {
        const { s, after } = rippledD()
        const copied = produce(after, d => {
          const track = rootComposition(d).tracks.find(t => t.id === s.music)!
          track.layers.push({ ...layer(d, s.bed), id: 'bed-copy' })
        })
        // Before the cut it is sound added; in the stretch, a second bed
        // that no bed of the baseline answers for.
        expect(ranges(s.p, copied).map(r => [r.t_start_us / S, r.t_end_us / S, r.only, r.sync_offset_us])).toEqual([[0, 2, 'audio', undefined], [2, 8, undefined, 2 * S]])
      })

      it('stays only out of sync when a clip a transition leaves is razor split', () => {
        const s = setupD()
        rootComposition(s.p).transitions.push({ id: 'fade', from_layer: s.c, to_layer: s.d, duration_us: S / 2, kind: { kind: 'Crossfade' }, extended_us: 0 })
        const after = produce(s.p, d => rippleB(d, s))
        const whole = sync(ranges(s.p, after))
        expect(whole.map(r => r[2])).toEqual(['sync'])
        // The cut retargets the transition to the half that now leaves into D.
        const split = cut(after, s.c, 3 * S)
        expect(rootComposition(split).transitions[0]!.from_layer).not.toBe(s.c)
        expect(sync(ranges(s.p, split))).toEqual(whole)
      })
    })

    it('states no sync where every track moved alike', () => {
      const s = setup()
      const after = produce(s.p, d => { remove(d, s.b); shift(d, s.c, -2 * S); closeBed(d, s, 2 * S, 4 * S) })
      expect(ranges(s.p, after).map(r => [r.class, r.sync_offset_us, r.only])).toEqual([['removed', undefined, undefined]])
    })

    it('states each stretch\'s own offset where the displacements change along one residual', () => {
      const s = setupD()
      const after = produce(s.p, d => { remove(d, s.b); shift(d, s.c, -2 * S); shift(d, s.d, -S) })
      // C plays 2 s early against the bed, D 1 s; where both stand against
      // it the picture parts disagree, so no one lag is true there.
      expect(sync(ranges(s.p, after))).toEqual([
        [2, 5, 'sync', 2 * S, 2 * S, 'music', undefined],
        [5, 6, 'sync', 2 * S, undefined, undefined, undefined],
        [6, 8, 'sync', S, S, 'music', undefined],
      ])
    })
  })

  it('reads a lift as a removal with its width, and an insert as an addition', () => {
    const s = setup()
    expect(brief(ranges(s.p, produce(s.p, d => { remove(d, s.b) }))))
      .toEqual([['removed', 2, 4, 2, 4]])
    const inserted = produce(s.p, d => {
      const track = rootComposition(d).tracks.find(t => t.id === s.picture)!
      track.layers.push({ ...layer(d, s.a), id: 'title', t_start_us: 6 * S, t_end_us: 7 * S, params: colorParams({ r: 1, g: 2, b: 3, a: 255 }, 64, 64) })
    })
    expect(brief(ranges(s.p, inserted))).toEqual([['added', 6, 7, 6, 6]])
  })

  it('finds no change in a razor split, which plays the same', () => {
    const s = setup()
    const ids = seededGen(1000)
    expect(ranges(s.p, produce(s.p, d => { applySplitLayer(d, ids, s.b, 3 * S, false) }))).toEqual([])
  })

  /** `setup` plus one clip on a track of its own over [0, 6) s, split at 3 s. */
  const splitOwnClip = (params: Layer['params'], prepare?: (p: Project) => void) => {
    const s = setup()
    prepare?.(s.p)
    const id = applyAddLayer(s.p, s.ids, applyAddTrack(s.p, s.ids, 'Own'), params, 0, 6 * S)
    return ranges(s.p, produce(s.p, d => { applySplitLayer(d, seededGen(1000), id, 3 * S, false) }))
  }

  it('finds no change in a razor split of a colour clip: it has no source, and both halves play what the clip did', () => {
    expect(splitOwnClip(colorParams({ r: 1, g: 2, b: 3, a: 255 }, 64, 64))).toEqual([])
  })

  it('finds no change in a razor split of a text clip with no entrance or exit', () => {
    expect(splitOwnClip(textParamsDefault('Title', { width: 1920, height: 1080 }))).toEqual([])
  })

  /** A text over [0, 6) s with an entrance and an exit. */
  const presetText = () => ({ ...textParamsDefault('Title', { width: 1920, height: 1080 }), intro: 'SlideUp', outro: 'FadeOut' }) as Layer['params']

  it('finds no change in a razor split of a text with an entrance and an exit: each half keeps the one at its own end', () => {
    expect(splitOwnClip(presetText())).toEqual([])
  })

  it('reads Delete start or end of a text with an entrance and an exit as the removal alone: the edge the cut leaves plays straight, as that moment did before', () => {
    for (const [part, expected] of [['start', [['removed', 0, 0, 0, 3]]], ['end', [['removed', 3, 3, 3, 6]]]] as const) {
      const ids = seededGen()
      const p = blankProject(ids, 'part')
      const clip = applyAddLayer(p, ids, rootComposition(p).tracks[0]!.id, presetText(), 0, 6 * S)
      const after = produce(p, d => { applyRippleDeletePart(d, ids, [clip], 3 * S, part, false) })
      expect(brief(ranges(p, after))).toEqual(expected)
    }
  })

  it('reads an entrance taken off a text as a change where it played', () => {
    const ids = seededGen()
    const p = blankProject(ids, 'entrance')
    const clip = applyAddLayer(p, ids, rootComposition(p).tracks[0]!.id, presetText(), 0, 6 * S)
    const after = produce(p, d => { (layer(d, clip).params as { intro: string | null }).intro = null })
    expect(brief(ranges(p, after))).toEqual([['modified', 0, TEXT_ANIM_US / S, 0, TEXT_ANIM_US / S]])
  })

  it('reads a colour clip whose animation starts later as a change: its values are still compared', () => {
    const s = setup()
    const key = (n: number, t_us: number, v: number) => ({
      id: `00000000-0000-0000-0000-0000000000f${n}`, t_us, value: { r: v, g: v, b: v, a: 255 },
      in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' },
    })
    const params = { ...colorParams({ r: 0, g: 0, b: 0, a: 255 }, 64, 64),
      color: { mode: 'Keyframed', extrapolate: { before: 'Hold', after: 'Hold' }, value: [key(1, 0, 0), key(2, 2 * S, 255)] } } as unknown as Layer['params']
    const id = applyAddLayer(s.p, s.ids, applyAddTrack(s.p, s.ids, 'Own'), params, 0, 6 * S)
    const after = produce(s.p, d => {
      for (const k of (layer(d, id).params as unknown as { color: { value: { t_us: number }[] } }).color.value) k.t_us += S
    })
    // The ramp ran over [0, 2) s and now runs over [1, 3) s.
    expect(brief(ranges(s.p, after))).toEqual([['modified', 0, 3, 0, 3]])
  })

  it('finds no change in a razor split of a clip with a keyframed effect parameter', () => {
    const s = setup()
    const id = applyAddLayer(s.p, s.ids, applyAddTrack(s.p, s.ids, 'Own'), colorParams({ r: 1, g: 2, b: 3, a: 255 }, 64, 64), 0, 6 * S)
    const radius = { mode: 'Keyframed', extrapolate: { before: 'Hold', after: 'Hold' }, value: [0, 6 * S].map((t_us, n) => ({
      id: `00000000-0000-0000-0000-0000000000e${n}`, t_us, value: 10 * n, in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' } })) }
    layer(s.p, id).effects = [{ id: 'blur', kind: 'blur', enabled: true, params: { radius } }] as unknown as Layer['effects']
    expect(ranges(s.p, produce(s.p, d => { applySplitLayer(d, seededGen(1000), id, 3 * S, false) }))).toEqual([])
  })

  it('finds no change in a razor split through a keyframed ramp: each half plays its part of the ramp', () => {
    const key = (n: number, t_us: number, v: number) => ({
      id: `00000000-0000-0000-0000-0000000000f${n}`, t_us, value: { r: v, g: v, b: v, a: 255 },
      in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' },
    })
    const params = { ...colorParams({ r: 0, g: 0, b: 0, a: 255 }, 64, 64),
      color: { mode: 'Keyframed', extrapolate: { before: 'Hold', after: 'Hold' }, value: [key(1, 0, 0), key(2, 6 * S, 240)] } } as unknown as Layer['params']
    expect(splitOwnClip(params)).toEqual([])
  })

  it('finds no change in a razor split of a sound with fades: each half keeps the fade at its own end', () => {
    const s = setup()
    Object.assign(layer(s.p, s.bed).params, { fade_in_us: S / 2, fade_out_us: S })
    expect(ranges(s.p, produce(s.p, d => { applySplitLayer(d, seededGen(1000), s.bed, 3 * S, false) }))).toEqual([])
  })

  it('finds no change in a razor split of an image with fades: each half keeps the fade at its own end', () => {
    const IMAGE = '00000000-0000-0000-0000-0000000000cc'
    const params = { ...imageOverlayParams(IMAGE), fade_in_us: S / 2, fade_out_us: S } as Layer['params']
    expect(splitOwnClip(params, p => { p.media_pool[IMAGE] = mediaItemTemplate(IMAGE, 'Image', null) })).toEqual([])
  })

  it('reads Delete start or end of a faded clip as the removal alone: the edge the cut leaves plays straight, as that moment did before', () => {
    for (const [part, expected] of [['start', [['removed', 0, 0, 0, 3]]], ['end', [['removed', 3, 3, 3, 6]]]] as const) {
      const ids = seededGen()
      const p = blankProject(ids, 'part')
      p.media_pool[VIDEO] = mediaItemTemplate(VIDEO, 'Video', 60 * S)
      const params = { ...videoClipParams(VIDEO, 0, 6 * S), fade_in_us: S, fade_out_us: S } as Layer['params']
      const clip = applyAddLayer(p, ids, rootComposition(p).tracks[0]!.id, params, 0, 6 * S)
      const after = produce(p, d => { applyRippleDeletePart(d, ids, [clip], 3 * S, part, false) })
      expect(brief(ranges(p, after))).toEqual(expected)
    }
  })

  it('narrows a fade added to a clip to the fade itself', () => {
    const s = setup()
    const after = produce(s.p, d => { (layer(d, s.c).params as { fade_in_us: number }).fade_in_us = S / 2 })
    expect(brief(ranges(s.p, after))).toEqual([['modified', 4, 4.5, 4, 4.5]])
    const retimed = produce(after, d => {
      Object.assign(layer(d, s.c).params, { fade_phase: { in: { num: 1, den: 3 }, out: { num: 0, den: 1 } } })
    })
    expect(ranges(after, retimed)).toMatchObject([{ t_start_us: 4 * S, t_end_us: 4.5 * S + 1 }])
  })

  it('reads a value change over a whole clip as that clip, picture only', () => {
    const s = setup()
    const after = produce(s.p, d => { (layer(d, s.c).params as { opacity: unknown }).opacity = { mode: 'Static', value: 0.5 } })
    const [r] = ranges(s.p, after)
    expect(brief([r!])).toEqual([['modified', 4, 6, 4, 6]])
    expect(r!.only).toBe('picture')
  })

  it('reads a shorter replacement as one modified range, both lengths kept', () => {
    const s = setup()
    const after = produce(s.p, d => {
      // B's 2 s become 1 s of other material; everything after closes up,
      // the music with it.
      const b = layer(d, s.b)
      b.t_end_us = 3 * S; Object.assign(b.params, { src_in_us: 30 * S, src_out_us: 31 * S })
      shift(d, s.c, -S)
      closeBed(d, s, 3 * S, 4 * S)
    })
    expect(brief(ranges(s.p, after))).toEqual([['modified', 2, 3, 2, 4]])
  })

  it('names in each range the changes that play in it', () => {
    const s = setup()
    const after = produce(s.p, d => {
      (layer(d, s.a).params as { opacity: unknown }).opacity = { mode: 'Static', value: 0.5 }
      ;(layer(d, s.c).params as { opacity: unknown }).opacity = { mode: 'Static', value: 0.5 }
    })
    expect(ranges(s.p, after).map(r => [r.t_start_us / S, r.change_ids])).toEqual([
      [0, [`Layer:${s.a}`]],
      [4, [`Layer:${s.c}`]],
    ])
  })

  it('reads new material where nothing played as one addition per stretch that plays, never the silence between', () => {
    const s = setup()
    const after = produce(s.p, d => {
      const track = rootComposition(d).tracks.find(t => t.id === s.picture)!
      const title = (id: string, t0: number) => ({ ...layer(d, s.a), id, t_start_us: t0, t_end_us: t0 + S, params: colorParams({ r: 1, g: 2, b: 3, a: 255 }, 64, 64) })
      track.layers.push(title('t1', 7 * S), title('t2', 9 * S))
    })
    expect(brief(ranges(s.p, after))).toEqual([['added', 7, 8, 6, 6], ['added', 9, 10, 6, 6]])
  })

  it('keeps a lift beside a changed stretch a range of its own', () => {
    const s = setupD()
    const after = produce(s.p, d => {
      (layer(d, s.c).params as { opacity: unknown }).opacity = { mode: 'Static', value: 0.5 }
      remove(d, s.d)
    })
    expect(ranges(s.p, after).map(r => [r.class, r.t_start_us / S, r.t_end_us / S])).toEqual([['modified', 4, 6], ['removed', 6, 8]])
  })

  it('compares a Group by what it shows of its composition', () => {
    const ids = seededGen()
    const p = blankProject(ids, 'groups')
    p.media_pool[VIDEO] = mediaItemTemplate(VIDEO, 'Video', 60 * S)
    const inner = structuredClone(rootComposition(p))
    inner.id = 'inner'; inner.tracks.forEach((t, i) => { t.id = `inner-track-${i}` })
    inner.tracks[0]!.layers = []
    p.compositions[inner.id] = inner
    applyAddLayer(p, ids, inner.tracks[0]!.id, videoClipParams(VIDEO, 0, 4 * S), 0, 4 * S)
    applyAddLayer(p, ids, inner.tracks[0]!.id, videoClipParams(VIDEO, 10 * S, 14 * S), 4 * S, 8 * S)
    inner.duration_us = 8 * S
    const group = applyAddGroupLayer(p, ids, inner.id, rootComposition(p).tracks[0]!.id, 0, 8 * S)
    // Show only the Group's first 4 s.
    const g = layer(p, group); g.t_end_us = 4 * S; (g.params as { src_out_us: number }).src_out_us = 4 * S
    const second = p.compositions.inner!.tracks[0]!.layers[1]!.id
    const after = produce(p, d => { (layer(d, second).params as { opacity: unknown }).opacity = { mode: 'Static', value: 0.5 } })
    const rs = ranges(p, after)
    // Inside, the change is where it is; outside, the Group never shows it.
    expect(rs.map(r => [r.composition_id, r.t_start_us / S, r.t_end_us / S])).toEqual([['inner', 4, 8]])
  })

  it('ends an inner edit at the last playing frame even when the Group has an empty tail', () => {
    const s = setup()
    const { layerId } = applyGroupsCreate(s.p, s.ids, [s.a, s.b, s.c], null)
    const before = produce(s.p, d => { layer(d, s.c).enabled = false })
    const after = produce(before, d => { layer(d, s.b).enabled = false })
    expect(layer(before, layerId).t_end_us).toBe(6 * S)
    expect(ranges(before, after).filter(r => r.composition_id === s.root))
      .toMatchObject([{ t_start_us: 2 * S, t_end_us: 4 * S }])
  })
})

describe('diffRanges reads what a piece plays', () => {
  const HASH = 'a'.repeat(64), OTHER_HASH = 'b'.repeat(64)
  const AGAIN = '00000000-0000-0000-0000-0000000000a2'
  const pending = (id: string) => `pending-${id}`
  /** `setup`, its picture file holding `hash`, and `again`: the same file
   *  imported a second time, holding `againHash`. */
  const imported = (hash: string, againHash: string) => {
    const s = setup()
    s.p.media_pool[VIDEO]!.file_hash_blake3 = hash
    s.p.media_pool[AGAIN] = { ...mediaItemTemplate(AGAIN, 'Video', 60 * S), file_hash_blake3: againHash }
    return s
  }
  /** B placed again from the second import, where it was. */
  const placedAgain = (d: Project, s: ReturnType<typeof setup>) => { (layer(d, s.b).params as { media: string }).media = AGAIN }

  it('reads a clip placed again from a file imported twice as the same picture: a medium is its bytes, not its id', () => {
    const s = imported(HASH, HASH)
    expect(ranges(s.p, produce(s.p, d => { placedAgain(d, s) }))).toEqual([])
  })

  it('reads a medium whose recorded bytes differ as playing differently wherever it plays', () => {
    const s = imported(HASH, HASH)
    // Only the pool changes: every composition object is the baseline's own.
    const after = produce(s.p, d => { d.media_pool[VIDEO]!.file_hash_blake3 = OTHER_HASH })
    expect(after.compositions).toBe(s.p.compositions)
    expect(brief(ranges(s.p, after))).toEqual([['modified', 0, 6, 0, 6]])
  })

  it('reads a medium by its id while its hash is pending, and a hash landing as no change', () => {
    // Two imports still hashing cannot be told the same file.
    const unhashed = imported(pending(VIDEO), pending(AGAIN))
    expect(brief(ranges(unhashed.p, produce(unhashed.p, d => { placedAgain(d, unhashed) })))).toEqual([['modified', 2, 4, 2, 4]])
    // The baseline read the import before its hash landed, the one change
    // the app makes to a recorded hash.
    const hashing = imported(pending(VIDEO), pending(AGAIN))
    expect(ranges(hashing.p, produce(hashing.p, d => { d.media_pool[VIDEO]!.file_hash_blake3 = HASH }))).toEqual([])
    // Since, both hashed alike and B plays from the second.
    const landed = imported(pending(VIDEO), pending(AGAIN))
    const after = produce(landed.p, d => {
      d.media_pool[VIDEO]!.file_hash_blake3 = HASH
      d.media_pool[AGAIN]!.file_hash_blake3 = HASH
      placedAgain(d, landed)
    })
    expect(ranges(landed.p, after)).toEqual([])
  })

  it('reads a medium inside a Group by its bytes, where the Group shows it', () => {
    /** A clip of the picture file at [0, 4 s), moved into a Group. */
    const grouped = () => {
      const ids = seededGen()
      const p = blankProject(ids, 'grouped')
      p.media_pool[VIDEO] = { ...mediaItemTemplate(VIDEO, 'Video', 60 * S), file_hash_blake3: HASH }
      p.media_pool[AGAIN] = { ...mediaItemTemplate(AGAIN, 'Video', 60 * S), file_hash_blake3: HASH }
      p.media_pool[MUSIC] = { ...mediaItemTemplate(MUSIC, 'Video', 60 * S), file_hash_blake3: OTHER_HASH }
      const clip = applyAddLayer(p, ids, rootComposition(p).tracks[0]!.id, videoClipParams(VIDEO, 0, 4 * S), 0, 4 * S)
      applyGroupsCreate(p, ids, [clip], null)
      return { p, clip }
    }
    const playing = (media: string) => {
      const { p, clip } = grouped()
      return ranges(p, produce(p, d => { (layer(d, clip).params as { media: string }).media = media })).map(r => r.composition_id === p.root_id ? 'root' : 'group')
    }
    expect({ 'the same file imported again': playing(AGAIN), 'another file': playing(MUSIC) })
      .toEqual({ 'the same file imported again': [], 'another file': ['root', 'group'] })
  })

  it('reads a stretch where an edited Motif or another file plays as more than out of sync, though the picture moved against the sound', () => {
    // A clip over [0, 4 s) moves a second later against the music bed; over
    // it an edited Motif, or another file under the clip's own id, plays.
    const readings = Object.fromEntries((['Motif edited', 'file swapped'] as const).map(what => {
      const ids = seededGen()
      const p = blankProject(ids, 'sync')
      p.media_pool[VIDEO] = { ...mediaItemTemplate(VIDEO, 'Video', 60 * S), file_hash_blake3: HASH }
      p.media_pool[AGAIN] = { ...mediaItemTemplate(AGAIN, 'Video', 60 * S), file_hash_blake3: OTHER_HASH }
      p.media_pool[MUSIC] = mediaItemTemplate(MUSIC, 'Audio', 60 * S)
      p.motifs.countdown = { uid: '00000000-0000-0000-0000-0000000000dd', revision: HASH, from: null }
      const clip = applyAddLayer(p, ids, rootComposition(p).tracks[0]!.id, videoClipParams(VIDEO, 0, 4 * S), 0, 4 * S)
      applyAddLayer(p, ids, applyAddTrack(p, ids, 'Overlay'), motifLayerParams('countdown', {}), 0, 4 * S)
      applyAddLayer(p, ids, applyAddTrack(p, ids, 'Music'), audioParams(MUSIC, 0, 8 * S), 0, 8 * S)
      const after = produce(p, d => {
        shift(d, clip, S)
        if (what === 'Motif edited') d.motifs.countdown!.revision = OTHER_HASH
        else (layer(d, clip).params as { media: string }).media = AGAIN
      })
      return [what, ranges(p, after).map(r => [r.class, r.t_start_us / S, r.t_end_us / S, r.sync_offset_us ?? null, r.only ?? null])]
    }))
    // Past the Motif, the clip only plays later than the music. Another file
    // is other content, and nothing of it played before to be out of sync
    // with: the picture is gone, then another, then new.
    expect(readings).toEqual({
      'Motif edited': [['modified', 0, 4, S, null], ['modified', 4, 5, S, 'sync']],
      'file swapped': [['removed', 0, 1, null, 'picture'], ['modified', 1, 4, null, 'picture'], ['added', 4, 5, null, 'picture']],
    })
  })

  it('reads a still image placed from another offset as the same picture, an animated one as a slipped clip', () => {
    const IMAGE = '00000000-0000-0000-0000-0000000000cc'
    const verdict = (metadata: Partial<MediaItem['metadata']>) => {
      const ids = seededGen()
      const p = blankProject(ids, 'image')
      p.media_pool[IMAGE] = { ...mediaItemTemplate(IMAGE, 'Image', null), metadata: { ...mediaItemTemplate(IMAGE, 'Image', null).metadata, ...metadata } }
      const id = applyAddLayer(p, ids, rootComposition(p).tracks[0]!.id, imageOverlayParams(IMAGE), 0, 3 * S)
      const after = produce(p, d => { Object.assign(layer(d, id).params, { content_window: { in_us: S / 2, out_us: S / 2 + 3 * S } }) })
      return brief(ranges(p, after))
    }
    // The animation's first half-second is gone from the head; half a second
    // more of it plays at the tail.
    const slipped = [['removed', 0, 0, 0, 0.5], ['added', 2.5, 3, 3, 3]]
    // An APNG's probe reports neither frames nor a duration: its container tells.
    expect({ still: verdict({}), animated: verdict({ duration_us: 4 * S, video: { nb_frames: 40 } }), apng: verdict({ container_format: 'apng' }) })
      .toEqual({ still: [], animated: slipped, apng: slipped })
  })

  it('reads a Motif edited inside a Group where the Group shows it, as inside the Group', () => {
    const ids = seededGen()
    const p = blankProject(ids, 'motif')
    p.motifs.countdown = { uid: '00000000-0000-0000-0000-0000000000dd', revision: HASH, from: null }
    const motif = applyAddLayer(p, ids, rootComposition(p).tracks[0]!.id, motifLayerParams('countdown', {}), 0, 4 * S)
    const { compositionId } = applyGroupsCreate(p, ids, [motif], null)
    const after = produce(p, d => { d.motifs.countdown!.revision = OTHER_HASH })
    expect(ranges(p, after).map(r => [r.composition_id, r.t_start_us / S, r.t_end_us / S, r.change_ids]))
      .toEqual([[p.root_id, 0, 4, ['Motif:countdown']], [compositionId, 0, 4, ['Motif:countdown']]])
  })

  it('makes a track reorder a cause only where the tracks it reorders play together', () => {
    // A title over A's first second; the agent lays the title track under
    // the picture and adds a card on a new track at [4, 5) s.
    const s = setup()
    const titles = applyAddTrack(s.p, s.ids, 'Titles')
    applyAddLayer(s.p, s.ids, titles, colorParams({ r: 255, g: 255, b: 255, a: 255 }, 1920, 1080), 0, S)
    const after = produce(s.p, d => {
      const tracks = rootComposition(d).tracks
      const [title] = tracks.splice(tracks.findIndex(t => t.id === titles), 1)
      tracks.splice(tracks.findIndex(t => t.id === s.picture), 0, title!)
    })
    let card = ''
    const carded = produce(after, d => { card = applyAddLayer(d, s.ids, applyAddTrack(d, s.ids, 'Cards'), colorParams({ r: 200, g: 0, b: 0, a: 255 }, 1920, 1080), 4 * S, 5 * S) })
    const rs = ranges(s.p, carded)
    expect(rs.map(r => [r.class, r.t_start_us / S, r.t_end_us / S, r.change_ids.filter(k => !k.startsWith('Track:'))])).toEqual([
      ['modified', 0, 1, [`Composition:${s.root}`]],
      // The card plays over no reordered pair: an addition of its own.
      ['added', 4, 5, [`Layer:${card}`]],
    ])
  })

  it('names the layers that moved a gap\'s edge as what changed its length', () => {
    const ids = seededGen()
    const p = blankProject(ids, 'gap')
    p.media_pool[VIDEO] = mediaItemTemplate(VIDEO, 'Video', 60 * S)
    const track = rootComposition(p).tracks[0]!.id
    const clip = applyAddLayer(p, ids, track, videoClipParams(VIDEO, 0, 2 * S), 0, 2 * S)
    const card = applyAddLayer(p, ids, track, colorParams({ r: 0, g: 0, b: 0, a: 255 }, 1920, 1080), 4 * S, 6 * S)
    const gaps = (after: Project) => ranges(p, after).filter(r => r.gap).map(r => [r.class, r.t_start_us / S, r.t_end_us / S, r.change_ids, r.only ?? null])
    // The card a second earlier: the black before it is a second shorter.
    expect(gaps(produce(p, d => shift(d, card, -S)))).toEqual([['removed', 2, 3, [`Layer:${card}`], null]])
    // The clip a second later, the card where it was: black opens before
    // the clip and closes after it, both the clip's doing.
    expect(gaps(produce(p, d => shift(d, clip, S))))
      .toEqual([['added', 0, 1, [`Layer:${clip}`], null], ['removed', 3, 4, [`Layer:${clip}`], null]])
  })

  it('makes an edited Motif a cause only where it played before as well', () => {
    const ids = seededGen()
    const p = blankProject(ids, 'motif')
    p.motifs.countdown = { uid: '00000000-0000-0000-0000-0000000000dd', revision: HASH, from: null }
    const overlay = rootComposition(p).tracks[0]!.id
    applyAddLayer(p, ids, overlay, motifLayerParams('countdown', {}), 0, 2 * S)
    // A plate under all of it lines the two sides up between the uses.
    applyAddLayer(p, ids, applyAddTrack(p, ids, 'Plate'), colorParams({ r: 0, g: 0, b: 0, a: 255 }, 1920, 1080), 0, 6 * S)
    let added = ''
    const after = produce(p, d => {
      d.motifs.countdown!.revision = OTHER_HASH
      added = applyAddLayer(d, ids, overlay, motifLayerParams('countdown', {}), 4 * S, 5 * S)
    })
    // A new use of it is the new layer, whatever the Motif's files hold.
    expect(ranges(p, after).map(r => [r.class, r.t_start_us / S, r.t_end_us / S, r.change_ids]))
      .toEqual([['modified', 0, 2, ['Motif:countdown']], ['added', 4, 5, [`Layer:${added}`]]])
  })
})

describe('markStructure', () => {
  it('marks what only splits, links or adds a track, and what plays differently or is seen outside playback not', () => {
    const s = setup()
    let track = ''
    const after = produce(s.p, d => {
      // A split of B plays as before; a link and an empty track play nothing.
      applySplitLayer(d, s.ids, s.b, 3 * S, false)
      applyLinksCreate(d, s.ids, [s.c, s.bed], false)
      track = applyAddTrack(d, s.ids, 'Spare')
      // A's name is seen in the timeline; C's opacity plays.
      layer(d, s.a).label = 'Opening'
      ;(layer(d, s.c).params as { opacity: unknown }).opacity = { mode: 'Static', value: 0.5 }
    })
    const changes = diffProjects(s.p, after)
    const marked = markStructure(changes, diffRanges(s.p, after, changes))
    const of = (prefix: string) => marked.filter(c => c.id.startsWith(prefix)).map(c => [c.id, c.structural ?? false])
    expect(of('Layer:').filter(([id]) => id !== `Layer:${s.a}` && id !== `Layer:${s.c}`).every(([, st]) => st)).toBe(true)
    expect(of(`Layer:${s.a}`)).toEqual([[`Layer:${s.a}`, false]])
    expect(of(`Layer:${s.c}`)).toEqual([[`Layer:${s.c}`, false]])
    expect(of('Link:').map(([, st]) => st)).toEqual([true])
    expect(of(`Track:${track}`)).toEqual([[`Track:${track}`, true]])
  })

  it('keeps a Composition track reorder non-structural even when its range also holds a layer change', () => {
    const s = setup()
    const top = applyAddTrack(s.p, s.ids, 'Top')
    const base = produce(s.p, d => {
      const tr = rootComposition(d).tracks.find(t => t.id === top)!
      tr.layers.push({ ...layer(d, s.a), id: 'over', t_start_us: 0, t_end_us: 2 * S, params: colorParams({ r: 10, g: 20, b: 30, a: 255 }, 64, 64) })
    })
    const after = produce(base, d => {
      const tracks = rootComposition(d).tracks
      const idx = tracks.findIndex(t => t.id === top)
      const [moved] = tracks.splice(idx, 1)
      tracks.unshift(moved!)
      ;(layer(d, s.a).params as { opacity: unknown }).opacity = { mode: 'Static', value: 0.5 }
    })
    const changes = diffProjects(base, after)
    const rs = diffRanges(base, after, changes)
    const marked = markStructure(changes, rs)
    const comp = marked.find(c => c.id.startsWith('Composition:'))!
    expect(comp.structural).toBeUndefined()
  })
})

describe('placeRanges', () => {
  it('moves a range found between earlier snapshots to where its content plays now', () => {
    const s = setup()
    const then = produce(s.p, d => { (layer(d, s.c).params as { opacity: unknown }).opacity = { mode: 'Static', value: 0.5 } })
    const found = ranges(s.p, then)
    // A later ripple pulls everything after A two seconds earlier.
    const now = produce(then, d => {
      remove(d, s.b); shift(d, s.c, -2 * S)
      closeBed(d, s, 2 * S, 4 * S)
    })
    expect(placeRanges(found, then, now).map(r => [r.t_start_us / S, r.t_end_us / S])).toEqual([[2, 4]])
  })

  it('keeps a range in place when the hash of the file under it lands in between', () => {
    const s = setup()
    s.p.media_pool[VIDEO]!.file_hash_blake3 = `pending-${VIDEO}`
    const then = produce(s.p, d => { (layer(d, s.c).params as { opacity: unknown }).opacity = { mode: 'Static', value: 0.5 } })
    const now = produce(then, d => { d.media_pool[VIDEO]!.file_hash_blake3 = 'a'.repeat(64) })
    expect(placeRanges(ranges(s.p, then), then, now).map(r => [r.t_start_us / S, r.t_end_us / S])).toEqual([[4, 6]])
  })
})

describe('diffRanges classes a range by what its two sides play', () => {
  /** `setup` with a white title card over [3,5) s on a track of its own. */
  function setupTitle() {
    const s = setup()
    const titles = applyAddTrack(s.p, s.ids, 'Titles')
    const title = applyAddLayer(s.p, s.ids, titles, colorParams({ r: 255, g: 255, b: 255, a: 255 }, 64, 64), 3 * S, 5 * S)
    return { ...s, titles, title }
  }
  const classes = (rs: readonly ChangedRange[]) => rs.map(r => [r.class, r.t_start_us / S, r.t_end_us / S])

  it('reads a tail trimmed off over a music bed as a removal, as a lift of the whole clip is', () => {
    const s = setup()
    const lifted = produce(s.p, d => { remove(d, s.b) })
    const trimmed = produce(s.p, d => { const b = layer(d, s.b); b.t_end_us = 3 * S; (b.params as { src_out_us: number }).src_out_us = 11 * S })
    expect(classes(ranges(s.p, lifted))).toEqual([['removed', 2, 4]])
    expect(classes(ranges(s.p, trimmed))).toEqual([['removed', 3, 4]])
  })

  it('reads a clip drawn out into a hole in the picture as an addition, as a new clip there is', () => {
    const s = setup()
    const holed = produce(s.p, d => { remove(d, s.b) })
    const drawn = produce(holed, d => { const a = layer(d, s.a); a.t_end_us = 3 * S; (a.params as { src_out_us: number }).src_out_us = 3 * S })
    expect(classes(ranges(holed, drawn))).toEqual([['added', 2, 3]])
  })

  it('reads a moved title as an addition where it plays now and a removal where it played', () => {
    const s = setupTitle()
    const moved = produce(s.p, d => { shift(d, s.title, -2.5 * S) })
    expect(classes(ranges(s.p, moved))).toEqual([['added', 0.5, 2.5], ['removed', 3, 5]])
  })

  it('leaves the ranges as they were when a clip in one is razor split: the halves play what the clip did', () => {
    const s = setupTitle()
    const moved = produce(s.p, d => { shift(d, s.title, -2.5 * S) })
    const split = produce(moved, d => { applySplitLayer(d, s.ids, s.title, 1.5 * S, false) })
    expect(brief(ranges(s.p, split))).toEqual(brief(ranges(s.p, moved)))
  })

  it('makes a copy laid over its original the cause of its range, whatever is split beside it', () => {
    const s = setupTitle()
    let copy = ''
    const doubled = produce(s.p, d => {
      const over = applyAddTrack(d, s.ids, 'Titles 2')
      copy = applyAddLayer(d, s.ids, over, structuredClone(layer(s.p, s.title).params), 3 * S, 5 * S)
    })
    const [r] = ranges(s.p, doubled)
    expect(brief([r!])).toEqual([['added', 3, 5, 3, 5]])
    expect(rangeCauses(r!)).toEqual([`Layer:${copy}`])
    expect(r!.same_ids ?? []).not.toContain(`Layer:${copy}`)
    // C, split under the copy, plays the same: no cause, and the range stands.
    const split = produce(doubled, d => { applySplitLayer(d, s.ids, s.c, 5 * S, false) })
    const [after] = ranges(s.p, split)
    expect(brief([after!])).toEqual([['added', 3, 5, 3, 5]])
    expect(rangeCauses(after!)).toEqual([`Layer:${copy}`])
  })

  it('keeps a stretch whose layers moved apart one modified range, though its end lost its picture', () => {
    const s = setup()
    // The picture closes up over A; the bed stays, so its last 2 s play alone.
    const after = produce(s.p, d => { remove(d, s.a); shift(d, s.b, -2 * S); shift(d, s.c, -2 * S) })
    const [r, ...rest] = ranges(s.p, after)
    expect(rest).toEqual([])
    expect(brief([r!])).toEqual([['modified', 0, 6, 0, 6]])
    expect(r!.sync_offset_us).toBe(2 * S)
  })
})

describe('diffRanges compares only what plays, and sound without an order', () => {
  const trackOf = (d: Project, id: string) => rootComposition(d).tracks.find(t => t.id === id)!
  /** B lifted and C closed up over it; the bed is left where it was. */
  const rippled = (base: Project, s: ReturnType<typeof setup>) => produce(base, d => { remove(d, s.b); shift(d, s.c, -2 * S) })

  it('reads a ripple that leaves a switched-off music bed in place as the cut point alone', () => {
    const s = setup()
    const base = produce(s.p, d => { layer(d, s.bed).enabled = false })
    expect(brief(ranges(base, rippled(base, s)))).toEqual([['removed', 2, 2, 2, 4]])
  })

  it('reads the same ripple beside a bed on a switched-off track as the cut point alone', () => {
    const s = setup()
    const base = produce(s.p, d => { trackOf(d, s.music).enabled = false })
    expect(brief(ranges(base, rippled(base, s)))).toEqual([['removed', 2, 2, 2, 4]])
  })

  it('reads a clip switched off as picture removed where it played, and names it', () => {
    const s = setup()
    const after = produce(s.p, d => { layer(d, s.b).enabled = false })
    expect(ranges(s.p, after).map(r => [r.class, r.only, r.t_start_us / S, r.t_end_us / S, rangeCauses(r)])).toEqual([['removed', 'picture', 2, 4, [`Layer:${s.b}`]]])
    // Switched back on, it is an addition there.
    expect(ranges(after, s.p).map(r => [r.class, r.t_start_us / S, r.t_end_us / S])).toEqual([['added', 2, 4]])
  })

  it('finds no change in an edit of a clip that is switched off', () => {
    const s = setup()
    const base = produce(s.p, d => { layer(d, s.b).enabled = false })
    const after = produce(base, d => { (layer(d, s.b).params as { opacity: unknown }).opacity = { mode: 'Static', value: 0.5 } })
    expect(diffProjects(base, after).map(c => c.id)).toEqual([`Layer:${s.b}`])
    expect(ranges(base, after)).toEqual([])
  })

  it('finds no change in a sound moved to another track, or in sound tracks reordered', () => {
    const s = setup()
    const spare = applyAddTrack(s.p, s.ids, 'Spare')
    const voice = applyAddLayer(s.p, s.ids, spare, audioParams(MUSIC, 30 * S, 34 * S), 1 * S, 5 * S)
    // The two sounds swap tracks.
    const swapped = produce(s.p, d => {
      const a = trackOf(d, s.music), b = trackOf(d, spare)
      ;[a.layers, b.layers] = [b.layers, a.layers]
    })
    expect(diffProjects(s.p, swapped).map(c => c.id).sort()).toEqual([`Layer:${s.bed}`, `Layer:${voice}`].sort())
    expect(ranges(s.p, swapped)).toEqual([])
    // The sound tracks trade places among the tracks, the picture between them.
    const reordered = produce(s.p, d => {
      const tracks = rootComposition(d).tracks
      const i = tracks.findIndex(t => t.id === s.music), j = tracks.findIndex(t => t.id === spare)
      ;[tracks[i], tracks[j]] = [tracks[j]!, tracks[i]!]
    })
    expect(diffProjects(s.p, reordered).map(c => c.id)).toEqual([`Composition:${s.root}`])
    expect(ranges(s.p, reordered)).toEqual([])
  })

  it('leaves a track reorder out of the causes of a range where only sound tracks traded places', () => {
    const s = setup()
    const spare = applyAddTrack(s.p, s.ids, 'Spare')
    applyAddLayer(s.p, s.ids, spare, audioParams(MUSIC, 30 * S, 34 * S), 1 * S, 5 * S)
    const after = produce(s.p, d => {
      const tracks = rootComposition(d).tracks
      const i = tracks.findIndex(t => t.id === s.music), j = tracks.findIndex(t => t.id === spare)
      ;[tracks[i], tracks[j]] = [tracks[j]!, tracks[i]!]
      ;(layer(d, s.b).params as { opacity: unknown }).opacity = { mode: 'Static', value: 0.5 }
    })
    expect(ranges(s.p, after).map(r => [r.t_start_us / S, r.t_end_us / S, r.change_ids])).toEqual([[2, 4, [`Layer:${s.b}`]]])
  })
})

describe('diffRanges same_ids', () => {
  it('names the layers that play the same in a range, apart from its causes', () => {
    const s = setup()
    const after = produce(s.p, d => {
      const bed = layer(d, s.bed); bed.t_start_us = 1 * S; (bed.params as AudioParams).src_in_us = 1 * S
      remove(d, s.c)
    })
    const out = ranges(s.p, after)
    const at = (t: number) => out.find(r => r.t_start_us === t)!
    // [0,1): the bed's head is gone; A plays there as it did.
    expect(at(0).change_ids).toEqual(expect.arrayContaining([`Layer:${s.bed}`]))
    expect(at(0).same_ids ?? []).not.toContain(`Layer:${s.bed}`)
    // [4,6): C is lifted; the bed, trimmed at its head, plays the same here.
    expect(at(4 * S).change_ids).toEqual(expect.arrayContaining([`Layer:${s.c}`, `Layer:${s.bed}`]))
    expect(at(4 * S).same_ids).toEqual([`Layer:${s.bed}`])
  })

  it('reads a range by its causes: an addition over a modified clip that plays the same there is an addition', () => {
    const s = setup()
    const titles = applyAddTrack(s.p, s.ids, 'Titles')
    const after = produce(s.p, d => {
      const bed = layer(d, s.bed); bed.t_start_us = 1 * S; (bed.params as AudioParams).src_in_us = 1 * S
      const track = rootComposition(d).tracks.find(t => t.id === titles)!
      track.layers.push({ ...layer(d, s.a), id: 'title', t_start_us: 4 * S, t_end_us: 5 * S, params: colorParams({ r: 1, g: 2, b: 3, a: 255 }, 64, 64) })
    })
    const at4 = ranges(s.p, after).find(r => r.t_start_us === 4 * S)!
    expect(at4.same_ids).toEqual([`Layer:${s.bed}`])
    expect(at4.class).toBe('added')
  })

  it('makes every layer playing in a cut stretch a cause: nothing plays the same where nothing plays', () => {
    const s = setup()
    const after = produce(s.p, d => { remove(d, s.b); shift(d, s.c, -2 * S); closeBed(d, s, 2 * S, 4 * S) })
    const [cut] = ranges(s.p, after)
    // B is gone, and the bed lost its stretch under B with it.
    expect(cut!.t_end_us - cut!.t_start_us).toBe(0)
    expect(cut!.same_ids).toBeUndefined()
    expect(rangeCauses(cut!)).toEqual(expect.arrayContaining([`Layer:${s.b}`, `Layer:${s.bed}`]))
  })

  it('marks an unchanged inner Group layer in same_ids and classifies an inner audio edit as audio-only on root', () => {
    const ids = seededGen()
    const p = blankProject(ids, 'group-inner')
    p.media_pool[VIDEO] = mediaItemTemplate(VIDEO, 'Video', 60 * S)
    p.media_pool[MUSIC] = mediaItemTemplate(MUSIC, 'Audio', 60 * S)
    const inner = structuredClone(rootComposition(p))
    inner.id = 'inner'; inner.tracks.forEach((t, i) => { t.id = `inner-track-${i}` })
    inner.tracks.forEach(t => { t.layers = [] })
    p.compositions[inner.id] = inner
    const innerVid = applyAddLayer(p, ids, inner.tracks[0]!.id, videoClipParams(VIDEO, 0, 6 * S), 0, 6 * S)
    const innerAud = applyAddLayer(p, ids, inner.tracks[1]!.id, audioParams(MUSIC, 0, 2 * S), 0, 2 * S)
    inner.duration_us = 6 * S
    applyAddGroupLayer(p, ids, inner.id, rootComposition(p).tracks[0]!.id, 0, 6 * S)
    const after = produce(p, d => {
      // Split the inner video at 4 s (unchanged in [0, 2 s)) and change inner audio gain at [0, 2 s).
      applySplitLayer(d, ids, innerVid, 4 * S, false)
      ;(layer(d, innerAud).params as AudioParams).gain_db = { mode: 'Static', value: -6 }
    })
    const rootRange = ranges(p, after).find(r => r.composition_id === p.root_id && r.t_start_us === 0)!
    expect(rootRange.same_ids).toContain(`Layer:${innerVid}`)
    expect(rangeCauses(rootRange)).toEqual([`Layer:${innerAud}`])
    expect(rootRange.only).toBe('audio')
  })
})

describe('playback comparison across review and recordings', () => {
  const compare = (p: Project, after: Project) => {
    const playback = recordPlayback(p, p.root_id, 0, 2 * S)
    return { ranges: brief(ranges(p, after)), same: replay(after, playback)?.same }
  }

  it('binds simultaneous transitions to their inputs and ignores an inactive visual pair', () => {
    const ids = seededGen(), p = blankProject(ids, 'transitions')
    const c = rootComposition(p)
    const paint = (track: string, start: number, r: number) =>
      applyAddLayer(p, ids, track, colorParams({ r, g: 0, b: 0, a: 255 }, 64, 64), start, start + 2 * S)
    const t = c.tracks[0]!.id, u = applyAddTrack(p, ids, 'second')
    const a = paint(t, 0, 10), b = paint(t, 2 * S, 20)
    const x = paint(u, 0, 30), y = paint(u, 2 * S, 40)
    const cross = { kind: 'Crossfade' } as const, wipe = { kind: 'Wipe', direction: 'left' } as const
    const first = applyAddTransition(p, ids, a, b, S, cross).id
    const second = applyAddTransition(p, ids, x, y, S, wipe).id
    const swapped = produce(p, d => {
      applyRemoveTransition(d, first, ids)
      applyRemoveTransition(d, second, ids)
      applyAddTransition(d, ids, x, y, S, cross)
      applyAddTransition(d, ids, a, b, S, wipe)
    })
    expect(compare(p, swapped)).toEqual({ ranges: [['modified', 1, 2, 1, 2]], same: false })
    const reversed = produce(p, d => { rootComposition(d).transitions.reverse() })
    expect(compare(p, reversed)).toEqual({ ranges: [], same: true })
    const off = produce(p, d => { layer(d, a).enabled = false })
    const changed = produce(off, d => { rootComposition(d).transitions[0]!.kind = wipe })
    expect(compare(off, changed)).toEqual({ ranges: [], same: true })
  })

  it('compares all occurrences of a sound by their values, including a crossfade with one audible side', () => {
    const ids = seededGen(), p = blankProject(ids, 'mix')
    p.media_pool[MUSIC] = mediaItemTemplate(MUSIC, 'Audio', 10 * S)
    const t = rootComposition(p).tracks[0]!.id, u = applyAddTrack(p, ids, 'second')
    const a = applyAddLayer(p, ids, t, audioParams(MUSIC, 0, 2 * S), 0, 2 * S)
    const b = applyAddLayer(p, ids, t, audioParams(MUSIC, 3 * S, 5 * S), 2 * S, 4 * S)
    const copy = applyAddLayer(p, ids, u, audioParams(MUSIC, 0, 2 * S), 0, 2 * S)
    ;(layer(p, copy).params as AudioParams).gain_db = { mode: 'Static', value: -10 }
    ;(layer(p, b).params as AudioParams).mute = true
    const reversed = produce(p, d => { rootComposition(d).tracks.reverse() })
    expect(compare(p, reversed)).toEqual({ ranges: [], same: true })
    const faded = produce(p, d => { applyAddTransition(d, ids, a, b, S, { kind: 'Crossfade' }) })
    expect(compare(p, faded)).toEqual({ ranges: [['modified', 1, 2, 1, 2]], same: false })
    expect(ranges(p, faded)[0]!.only).toBe('audio')
  })

  it('follows playing layers alone and excludes tags and inactive effects from their values', () => {
    const s = setup()
    layer(s.p, s.a).enabled = false
    const title = applyAddLayer(s.p, s.ids, applyAddTrack(s.p, s.ids, 'Title'),
      textParamsDefault('Opening', rootComposition(s.p)), 0, 2 * S)
    const after = produce(s.p, d => {
      shift(d, s.a, 8 * S)
      const l = layer(d, title)
      if (l.params.kind === 'Text') l.params.graphic_role = 'title'
      l.effects.push({ id: s.ids(), kind: 'blur', enabled: false, params: { strength: { mode: 'Static', value: 2 } } })
    })
    expect(compare(s.p, after)).toEqual({ ranges: [], same: true })
    const enabled = produce(after, d => { layer(d, title).effects[0]!.enabled = true })
    expect(compare(s.p, enabled).same).toBe(false)
  })

  it('aligns reused material globally and does not report drift between successive shots', () => {
    const sequence = (word: string) => {
      const ids = seededGen(), p = blankProject(ids, 'repeat')
      p.media_pool[VIDEO] = mediaItemTemplate(VIDEO, 'Video', 60 * S)
      for (const [i, shot] of [...word].entries()) {
        const src = shot === 'A' ? 0 : 10 * S
        applyAddLayer(p, ids, rootComposition(p).tracks[0]!.id, videoClipParams(VIDEO, src, src + S), i * S, (i + 1) * S)
      }
      return p
    }
    const base = sequence('ABA')
    const inserted = produce(base, d => {
      const shots = rootComposition(d).tracks[0]!.layers
      for (const shot of shots) shift(d, shot.id, S)
      shots.unshift({ ...shots[1]!, id: 'copy', t_start_us: 0, t_end_us: S })
      rootComposition(d).duration_us = 4 * S
    })
    expect(brief(ranges(base, inserted))).toEqual([['added', 0, 1, 0, 0]])
    expect(ranges(sequence('AB'), sequence('BAA')).some(r => r.sync_offset_us)).toBe(false)
    const shared = ranges(sequence('AAB'), sequence('BABAB'))
    expect(shared.map(r => r.change_ids.length > 0)).toEqual([true, true])
  })

  it('carries a nested picture reorder to the film and covers only the Group time actually used', () => {
    const s = setup()
    const card = applyAddLayer(s.p, s.ids, applyAddTrack(s.p, s.ids, 'Card'),
      colorParams({ r: 42, g: 1, b: 2, a: 255 }, 64, 64), 0, 2 * S)
    const { compositionId, layerId } = applyGroupsCreate(s.p, s.ids, [s.a, card, s.bed], null)
    const g = layer(s.p, layerId)
    g.t_end_us = 2 * S
    if (g.params.kind === 'CompositionRef') g.params.src_out_us = 2 * S
    const reordered = produce(s.p, d => { d.compositions[compositionId]!.tracks.reverse() })
    const rs = ranges(s.p, reordered)
    expect(rs.map(r => [r.change_ids, r.covered_by_film])).toEqual([
      [[`Composition:${compositionId}`], undefined], [[`Composition:${compositionId}`], true],
    ])
    const louder = produce(s.p, d => { d.audio_roles.music = { gain_db: 3, solo: false, muted: false } })
    const music = ranges(s.p, louder)
    expect(music.find(r => r.composition_id === compositionId)).toMatchObject({ t_end_us: 6 * S, change_ids: ['AudioRole:music'] })
    expect(music.some(r => r.covered_by_film)).toBe(false)
  })
})
