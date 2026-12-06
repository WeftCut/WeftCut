// apps/desktop/src/main/state/mutations/split.test.ts
import { describe, it, expect } from 'vitest'
import { seededGen } from '../ids'
import { blankProject, type Animated, type Keyframe, type Layer, type LayerParams, type Marker, type Project, type Rgba, type Tangent, type Transition } from '../model'
import { validate } from '../validate'
import { applySplitLayer, applySplitLinked } from './split'
import { audioParams, imageOverlayParams, mediaItemTemplate, videoClipParams } from './media'
import { textParamsDefault } from './add'
import { markerHibernating } from '../summary'
import { applyLinksCreate } from './links'
import { isCommandFailure } from '../errors'
import { group, groupedProject, root } from '../__tests__/fixtures/project'
import { applyRippleDeletePart } from './ripple'
import { resolveAnimated, resolveAnimatedColor } from '../../../renderer/render/animated'

function color(id: string, t0: number, t1: number): Layer {
  const params: LayerParams = { kind: 'Color', color: { mode: 'Static', value: { r: 0, g: 0, b: 0, a: 255 } }, width: 1, height: 1 }
  return { id, label: null, t_start_us: t0, t_end_us: t1, enabled: true, locked: false, metadata: {}, params, effects: [] }
}
function one(): Project {
  const p = blankProject(seededGen(), 't'); root(p).tracks[0].layers = [color('a', 0, 1_000_000)]; return p
}
function expectCmd(fn: () => void, code: string) {
  try { fn(); throw new Error(`expected ${code}`) } catch (e) { expect(isCommandFailure(e) && e.err.error).toBe(code) }
}

describe('applySplitLayer', () => {
  it('splits a layer into left[0,t) + right[t,end); right gets a fresh id; left keeps id', () => {
    const p = one()
    const r = applySplitLayer(p, seededGen(), 'a', 400_000, false)
    expect(r.left).toBe('a')
    const layers = root(p).tracks[0].layers
    expect(layers.length).toBe(2)
    expect(layers[0].id).toBe('a'); expect(layers[0].t_start_us).toBe(0)
    expect(layers[1].id).toBe(r.right)
    expect(layers[1].t_start_us).toBe(layers[0].t_end_us) // contiguous at the split point
    expect(layers[1].t_end_us).toBe(1_000_000)
  })
  it('rejects a split at/outside the layer bounds', () => {
    expectCmd(() => applySplitLayer(one(), seededGen(), 'a', 0, false), 'SplitOutsideLayer')
    expectCmd(() => applySplitLayer(one(), seededGen(), 'a', 1_000_000, false), 'SplitOutsideLayer')
    expectCmd(() => applySplitLayer(one(), seededGen(), 'a', 2_000_000, false), 'SplitOutsideLayer')
  })
  it('rejects a missing layer and a locked track', () => {
    expectCmd(() => applySplitLayer(one(), seededGen(), 'ghost', 100, false), 'LayerNotFound')
    const p = one(); root(p).tracks[0].locked = true
    expectCmd(() => applySplitLayer(p, seededGen(), 'a', 400_000, false), 'TrackLocked')
  })
  it('partitions src_in/src_out for media kinds', () => {
    const p = blankProject(seededGen(), 't')
    const vid: Layer = { id: 'v', label: null, t_start_us: 0, t_end_us: 1_000_000, enabled: true, locked: false, metadata: {},
      params: { kind: 'VideoClip', media: 'm', src_in_us: 500_000, src_out_us: 1_500_000, transform: { position: { mode: 'XY' as const, x: { mode: 'Static', value: 0 }, y: { mode: 'Static', value: 0 } },  scale_x: { mode: 'Static', value: 1 }, scale_y: { mode: 'Static', value: 1 }, rotation_deg: { mode: 'Static', value: 0 }, anchor_x: { mode: 'Static', value: 0 }, anchor_y: { mode: 'Static', value: 0 } } as any, opacity: { mode: 'Static', value: 1 }, crop: null } as any, effects: [] }
    root(p).tracks[0].layers = [vid]
    applySplitLayer(p, seededGen(), 'v', 400_000, false) // offset 400_000
    const [l, rr] = root(p).tracks[0].layers as any
    expect(l.params.src_out_us).toBe(900_000)  // src_in(500k) + offset(400k)
    expect(rr.params.src_in_us).toBe(900_000)  // src_in(500k) + offset(400k)
    expect(rr.params.src_out_us).toBe(1_500_000)
  })
  it('whichever half keeps the id, an anchored mark goes to the half that shows its source and stays awake', () => {
    for (const keep of ['left', 'right'] as const) {
      const gen = seededGen()
      const p = blankProject(gen, 't')
      root(p).tracks[0].layers = [{ id: 'v', label: null, t_start_us: 0, t_end_us: 1_000_000, enabled: true, locked: false,
        metadata: {}, params: videoClipParams('m', 500_000, 1_500_000), effects: [] }]
      const mark = (id: string, t: number, src: number): Marker => ({ id, t_us: t, end_t_us: null, label: id, note: '',
        color: { r: 0, g: 0, b: 0, a: 255 }, anchor: { layer: 'v', src_us: src } })
      // Source window [500 k, 1.5 M); the cut at 400 k divides it at 900 k.
      const head = mark('head', 200_000, 700_000), atCut = mark('at-cut', 400_000, 900_000), tail = mark('tail', 700_000, 1_200_000)
      root(p).markers.push(head, atCut, tail)
      p.media_pool.m = mediaItemTemplate('m', 'Video', 60_000_000)
      const [halves] = applySplitLinked(p, gen, 'v', 400_000, false, keep, 'partition', 'through')
      expect(halves[keep]).toBe('v')
      expect(head.anchor?.layer).toBe(halves.left)
      expect(atCut.anchor?.layer).toBe(halves.right) // the right half's first frame shows it
      expect(tail.anchor?.layer).toBe(halves.right)
      for (const m of [head, atCut, tail]) expect(markerHibernating(root(p), m)).toBe(false)
      expect(() => validate(p)).not.toThrow()
    }
  })

  it('a mark asleep before the split stays on the half that keeps the id, as neither half shows it', () => {
    for (const keep of ['left', 'right'] as const) {
      const gen = seededGen()
      const p = blankProject(gen, 't')
      root(p).tracks[0].layers = [{ id: 'v', label: null, t_start_us: 0, t_end_us: 1_000_000, enabled: true, locked: false,
        metadata: {}, params: videoClipParams('m', 500_000, 1_500_000), effects: [] }]
      // Source 1.8 s lies past the window, trimmed off the tail.
      const mk: Marker = { id: 'mk', t_us: 900_000, end_t_us: null, label: 'trimmed', note: '',
        color: { r: 0, g: 0, b: 0, a: 255 }, anchor: { layer: 'v', src_us: 1_800_000 } }
      root(p).markers.push(mk)
      applySplitLinked(p, gen, 'v', 400_000, false, keep, 'partition', 'through')
      expect(mk.anchor?.layer).toBe('v')
    }
  })

  it('whichever half keeps the id, and whether or not the other side stays, the head keeps only the fade-in and the tail only the fade-out', () => {
    for (const [keep, cut] of [['left', 'through'], ['right', 'through'], ['left', 'edge'], ['right', 'edge']] as const) {
      for (const params of [audioParams('m', 0, 4_000_000), imageOverlayParams('m'), videoClipParams('m', 0, 4_000_000)]) {
        const gen = seededGen()
        const p = blankProject(gen, 't')
        // A fractional part on both fades, as a retime leaves one.
        Object.assign(params, { fade_in_us: 500_000, fade_out_us: 1_000_000, fade_phase: { in: { num: 1, den: 3 }, out: { num: 2, den: 3 } } })
        root(p).tracks[0].layers = [{ id: 'f', label: null, t_start_us: 0, t_end_us: 4_000_000, enabled: true, locked: false, metadata: {}, params, effects: [] }]
        p.media_pool.m = mediaItemTemplate('m', 'Video', 60_000_000)
        const [halves] = applySplitLinked(p, gen, 'f', 2_000_000, false, keep, 'partition', cut)
        const byId = new Map(root(p).tracks[0].layers.map((l) => [l.id, l.params]))
        expect(byId.get(halves.left)).toMatchObject({ fade_in_us: 500_000, fade_out_us: 0, fade_phase: { in: { num: 1, den: 3 }, out: { num: 0, den: 1 } } })
        expect(byId.get(halves.right)).toMatchObject({ fade_in_us: 0, fade_out_us: 1_000_000, fade_phase: { in: { num: 0, den: 1 }, out: { num: 2, den: 3 } } })
        expect(() => validate(p)).not.toThrow()
      }
    }
  })

  it('whichever half keeps the id, and whether or not the other side stays, the head keeps only the text’s entrance and the tail only its exit', () => {
    for (const [keep, cut] of [['left', 'through'], ['right', 'through'], ['left', 'edge'], ['right', 'edge']] as const) {
      const gen = seededGen()
      const p = blankProject(gen, 't')
      const params: LayerParams = { ...textParamsDefault('Title', { width: 1920, height: 1080 }), intro: 'Typewriter', outro: 'SlideDown' }
      root(p).tracks[0].layers = [{ id: 'f', label: null, t_start_us: 0, t_end_us: 4_000_000, enabled: true, locked: false, metadata: {}, params, effects: [] }]
      const [halves] = applySplitLinked(p, gen, 'f', 2_000_000, false, keep, 'partition', cut)
      const byId = new Map(root(p).tracks[0].layers.map((l) => [l.id, l.params]))
      expect(byId.get(halves.left)).toMatchObject({ intro: 'Typewriter', outro: null })
      expect(byId.get(halves.right)).toMatchObject({ intro: null, outro: 'SlideDown' })
      expect(() => validate(p)).not.toThrow()
    }
  })

  it('a half whose kept fade has no fractional part keeps no fade phase', () => {
    const gen = seededGen()
    const p = blankProject(gen, 't')
    root(p).tracks[0].layers = [{ id: 'f', label: null, t_start_us: 0, t_end_us: 4_000_000, enabled: true, locked: false, metadata: {},
      params: { ...audioParams('m', 0, 4_000_000), fade_in_us: 500_000, fade_out_us: 1_000_000, fade_phase: { in: { num: 1, den: 3 }, out: { num: 0, den: 1 } } }, effects: [] }]
    const { right } = applySplitLayer(p, gen, 'f', 2_000_000, false)
    expect('fade_phase' in root(p).tracks[0].layers.find((l) => l.id === right)!.params).toBe(false)
  })

  it('whichever half keeps the id, the head takes a transition on the clip’s start and the tail one on its end', () => {
    for (const keep of ['left', 'right'] as const) {
      const gen = seededGen()
      const p = blankProject(gen, 't')
      // x → b → y, each pair overlapping by 1 s under its own transition.
      root(p).tracks[0].layers = [color('x', 0, 3_000_000), color('b', 2_000_000, 6_000_000), color('y', 5_000_000, 8_000_000)]
      const crossfade = (id: string, from: string, to: string): Transition =>
        ({ id, from_layer: from, to_layer: to, duration_us: 1_000_000, kind: { kind: 'Crossfade' }, extended_us: 0 })
      root(p).transitions = [crossfade('in', 'x', 'b'), crossfade('out', 'b', 'y')]
      validate(p)
      const [halves] = applySplitLinked(p, gen, 'b', 4_000_000, false, keep, 'partition', 'through')
      expect(halves[keep]).toBe('b')
      const byId = new Map(root(p).transitions.map((t) => [t.id, t]))
      expect(byId.get('in')).toMatchObject({ from_layer: 'x', to_layer: halves.left })
      expect(byId.get('out')).toMatchObject({ from_layer: halves.right, to_layer: 'y' })
      expect(() => validate(p)).not.toThrow()
    }
  })

  it('link spanning split: left and right halves form separate links', () => {
    const gen = seededGen()
    const p = blankProject(gen, 't')
    // a:[0,1s] and b:[0,1s] on track B linked; both span t=400k
    root(p).tracks[0].layers = [color('a', 0, 1_000_000)]
    root(p).tracks[1].layers = [color('b', 0, 1_000_000)]
    const gid = applyLinksCreate(p, gen, ['a', 'b'], false)
    const r = applySplitLayer(p, gen, 'a', 400_000, false)
    const link = root(p).links.find((g) => g.id === gid)!
    expect(link.members).toEqual(['a', 'b'])
    expect(root(p).links).toHaveLength(2)
    const rightLink = root(p).links.find((g) => g.id !== gid)!
    expect(rightLink.members).toEqual([r.right, root(p).tracks[1].layers[1].id].sort())
    expect(root(p).tracks[1].layers.length).toBe(2) // b was spanning → split too
  })
  it('keep right: every cut member keeps its id on the right half, and the right side keeps the link', () => {
    const gen = seededGen()
    const p = blankProject(gen, 't')
    root(p).tracks[0].layers = [color('a', 0, 1_000_000)]
    root(p).tracks[1].layers = [color('b', 0, 1_000_000)]
    const gid = applyLinksCreate(p, gen, ['a', 'b'], false)
    const halves = applySplitLinked(p, gen, 'a', 400_000, false, 'right', 'partition', 'through')
    expect(halves.map((h) => h.right)).toEqual(['a', 'b'])
    for (const [track, id] of [[0, 'a'], [1, 'b']] as const) {
      const [left, right] = root(p).tracks[track].layers
      expect([right.id, right.t_start_us]).toEqual([id, 400_000])
      expect(left.id).toBe(halves.find((h) => h.right === id)!.left)
    }
    expect(root(p).links.find((g) => g.id === gid)!.members).toEqual(['a', 'b'])
    expect(root(p).links.find((g) => g.id !== gid)!.members).toEqual(halves.map((h) => h.left).sort())
  })
  it('link whole: every half of the cut joins the one link, under its id', () => {
    const gen = seededGen()
    const p = blankProject(gen, 't')
    root(p).tracks[0].layers = [color('a', 0, 1_000_000)]
    root(p).tracks[1].layers = [color('b', 0, 1_000_000)]
    const gid = applyLinksCreate(p, gen, ['a', 'b'], false)
    const halves = applySplitLinked(p, gen, 'a', 400_000, false, 'right', 'whole', 'through')
    expect(root(p).links).toEqual([{ id: gid, members: halves.flatMap((h) => [h.left, h.right]).sort() }])
  })
  it('escape_link splits only the target, preserving the original link and leaving the right half unlinked', () => {
    const gen = seededGen()
    const p = blankProject(gen, 't')
    root(p).tracks[0].layers = [color('a', 0, 1_000_000)]
    root(p).tracks[1].layers = [color('b', 0, 1_000_000)]
    const gid = applyLinksCreate(p, gen, ['a', 'b'], false)
    const r = applySplitLayer(p, gen, 'a', 400_000, true)
    expect(root(p).tracks[1].layers.length).toBe(1) // sibling b NOT split (escape → no spanning fan-out)
    const link = root(p).links.find((g) => g.id === gid)!
    expect(link.members).toEqual(['a', 'b'])
    expect(root(p).links.some((g) => g.members.includes(r.right))).toBe(false)
  })
  it('partitions non-spanning members by side, including members touching the cut', () => {
    const gen = seededGen()
    const p = blankProject(gen, 't')
    root(p).tracks[0].layers = [color('a', 0, 1_000_000)]
    root(p).tracks[1].layers = [color('before', 0, 400_000), color('after', 400_000, 1_000_000)]
    const gid = applyLinksCreate(p, gen, ['a', 'before', 'after'], false)
    const r = applySplitLayer(p, gen, 'a', 400_000, false)
    expect(root(p).links.find((g) => g.id === gid)!.members).toEqual(['a', 'before'])
    expect(root(p).links.find((g) => g.id !== gid)!.members).toEqual([r.right, 'after'].sort())
    expect(root(p).tracks[1].layers.map((l) => [l.id, l.t_start_us, l.t_end_us]))
      .toEqual([['before', 0, 400_000], ['after', 400_000, 1_000_000]])
  })
  it.each(['left', 'right'])('does not leave a singleton link on the %s side', (side) => {
    const gen = seededGen()
    const p = blankProject(gen, 't')
    root(p).tracks[0].layers = [color('a', 0, 1_000_000)]
    root(p).tracks[1].layers = [side === 'left' ? color('b', 400_000, 1_000_000) : color('b', 0, 400_000)]
    const gid = applyLinksCreate(p, gen, ['a', 'b'], false)
    const r = applySplitLayer(p, gen, 'a', 400_000, false)
    expect(root(p).links).toHaveLength(1)
    expect(root(p).links[0].members).toEqual([side === 'left' ? r.right : r.left, 'b'].sort())
    if (side === 'right') expect(root(p).links[0].id).toBe(gid)
    else expect(root(p).links[0].id).not.toBe(gid)
  })
  it('a cut after the last key keeps every key on both halves, the right on its own clock', () => {
    const p = blankProject(seededGen(), 't')
    const c: Layer = {
      id: 'c', label: null, t_start_us: 0, t_end_us: 1_000_000, enabled: true, locked: false, metadata: {},
      params: { kind: 'Color', width: 1, height: 1, color: { mode: 'Keyframed', extrapolate: { before: 'Hold', after: 'Hold' }, value: [
        { id: 'k0', t_us: 0, value: { r: 10, g: 0, b: 0, a: 255 }, in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' } },
        { id: 'k1', t_us: 100_000, value: { r: 20, g: 0, b: 0, a: 255 }, in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' } },
      ] } }, effects: [],
    }
    root(p).tracks[0].layers = [c]
    applySplitLayer(p, seededGen(), 'c', 400_000, false) // offset = 400_000
    const left = root(p).tracks[0].layers[0].params
    const right = root(p).tracks[0].layers[1].params
    const times = (params: LayerParams) => params.kind === 'Color' && params.color.mode === 'Keyframed' ? params.color.value.map((k) => k.t_us) : null
    expect(times(left)).toEqual([0, 100_000])
    // Both keys lie before the right half's start, holding its last value there.
    expect(times(right)).toEqual([-400_000, -300_000])
  })
})

describe('applySplitLayer inside a Group, and of the Group layer itself', () => {
  it("splits the Group's layer in place; the root is untouched", () => {
    const { p, idGen, groupId, innerId } = groupedProject()
    const rootBefore = structuredClone(root(p))
    const r = applySplitLayer(p, idGen, innerId, 400_000, false)
    expect(group(p, groupId).tracks[0].layers.map((l) => l.id)).toEqual([r.left, r.right])
    expect(root(p)).toEqual(rootBefore)
  })
  it("splitting a CompositionRef divides its source window like a clip's (ADR 0052 §4)", () => {
    const { p, idGen, refLayerId } = groupedProject() // ref: t [0, 1 s), src [0, 1 s)
    const r = applySplitLayer(p, idGen, refLayerId, 400_000, false)
    const [left, right] = root(p).tracks[2].layers.map((l) => l.params as Extract<LayerParams, { kind: 'CompositionRef' }>)
    expect([left.src_in_us, left.src_out_us]).toEqual([0, 400_000])
    expect([right.src_in_us, right.src_out_us]).toEqual([400_000, 1_000_000])
    expect(root(p).tracks[2].layers.map((l) => [l.t_start_us, l.t_end_us])).toEqual([[0, 400_000], [400_000, 1_000_000]])
    expect(r.left).toBe(refLayerId)
  })
})

describe('a cut keeps what keyframed values play (docs/features.md#split-at-the-playhead)', () => {
  const S = 1_000_000
  const side = (x: number, y: number): Tangent => ({ x, y, mode: 'Free' })
  function key<T>(id: string, t: number, value: T, segment: Keyframe<T>['segment'] = { kind: 'Linear' }, out = side(1 / 3, 1 / 3), in_ = side(2 / 3, 2 / 3)): Keyframe<T> {
    return { id, t_us: t, value, in: in_, out, continuity: 'Broken', segment }
  }
  const track = <T>(...keys: Keyframe<T>[]): Animated<T> => ({ mode: 'Keyframed', value: keys, extrapolate: { before: 'Hold', after: 'Hold' } })
  // A fresh copy per read: the evaluator caches a track by its array.
  const at = (a: Animated<number>, t: number) => resolveAnimated(structuredClone(a), t, 0)
  const colourAt = (a: Animated<Rgba>, t: number) => resolveAnimatedColor(structuredClone(a), t, { r: 0, g: 0, b: 0, a: 0 })

  function clip(opacity: Animated<number>, t1 = 4 * S, effects: Layer['effects'] = []): Project {
    const p = blankProject(seededGen(), 't')
    const params = videoClipParams('m', 0, t1) as Extract<LayerParams, { kind: 'VideoClip' }>
    params.opacity = opacity
    root(p).tracks[0].layers = [{ id: 'v', label: null, t_start_us: 0, t_end_us: t1, enabled: true, locked: false, metadata: {}, params, effects }]
    return p
  }
  const opacityOf = (l: Layer) => (l.params as Extract<LayerParams, { kind: 'VideoClip' }>).opacity
  /** Every half plays, from its own start, exactly what the whole played from there. */
  function expectPlaysAsBefore(whole: Animated<number>, halves: Layer[], read: (l: Layer) => Animated<number>) {
    for (const h of halves) {
      const span = h.t_end_us - h.t_start_us
      for (let i = 0; i <= 16; i++) {
        const t = Math.round((span * i) / 16)
        expect(at(read(h), t), `${h.id} at ${t}`).toBe(at(whole, h.t_start_us + t))
      }
    }
  }
  function splitPlaysAsBefore(opacity: Animated<number>, cut: number) {
    const p = clip(structuredClone(opacity))
    applySplitLayer(p, seededGen(100), 'v', cut, false)
    expectPlaysAsBefore(opacity, root(p).tracks[0].layers, opacityOf)
  }

  it('a linear ramp across the cut plays on both halves as it did', () => {
    splitPlaysAsBefore(track(key('k0', 0, 0), key('k1', 4 * S, 1)), 2 * S)
  })

  it.each([
    ['ease in-out', side(0.42, 0), side(0.58, 1)],
    ['an overshooting back', side(0.68, -0.6), side(0.32, 1.6)],
  ])('a spline (%s) across the cut keeps its shape on both halves', (_, out, in_) => {
    splitPlaysAsBefore(track(key('k0', 0, 0.2), key('k1', S, 0.9, { kind: 'Spline' }, out), key('k2', 4 * S, 0.1, { kind: 'Linear' }, side(1 / 3, 1 / 3), in_)), 1_700_000)
  })

  it.each([
    ['Elastic', { kind: 'Elastic', dir: 'Out', amplitude: 1.5, period: 0.3 }],
    ['Bounce', { kind: 'Bounce', dir: 'InOut' }],
  ] as const)('a segment eased %s across the cut plays on both halves as it did', (_, segment) => {
    splitPlaysAsBefore(track(key('k0', 0, 0, segment), key('k1', 4 * S, 1)), 1_300_000)
  })

  it('a loop the halves play keeps its period on both halves', () => {
    splitPlaysAsBefore({ ...track(key('k0', S, 0), key('k1', 3 * S, 1, { kind: 'Spline' }), key('k2', 3_500_000, 0.5)), extrapolate: { before: 'Loop', after: 'PingPong' } } as Animated<number>, 2 * S)
  })

  it('a hold across the cut holds on both halves', () => {
    splitPlaysAsBefore(track(key('k0', 0, 0.3, { kind: 'Hold' }), key('k1', 4 * S, 1)), 2 * S)
  })

  it('a key exactly at the cut still starts the segment leaving it on the right half', () => {
    splitPlaysAsBefore(track(key('k0', 0, 0), key('k1', 2 * S, 1), key('k2', 4 * S, 0)), 2 * S)
  })

  it('a colour ramp across the cut plays on both halves as it did', () => {
    const p = blankProject(seededGen(), 't')
    const colour = track<Rgba>(key('k0', 0, { r: 250, g: 10, b: 40, a: 255 }), key('k1', 4 * S, { r: 0, g: 200, b: 255, a: 128 }))
    root(p).tracks[0].layers = [{ ...color('c', 0, 4 * S), params: { kind: 'Color', width: 1, height: 1, color: structuredClone(colour) } }]
    applySplitLayer(p, seededGen(100), 'c', 1_300_000, false)
    for (const h of root(p).tracks[0].layers)
      for (let t = 0; t <= h.t_end_us - h.t_start_us; t += 100_000)
        expect(colourAt((h.params as Extract<LayerParams, { kind: 'Color' }>).color, t), `${h.id} at ${t}`).toEqual(colourAt(colour, h.t_start_us + t))
  })

  it("an effect's keyframed parameter plays on both halves as it did", () => {
    const radius = track(key('k0', 0, 0), key('k1', 4 * S, 10))
    const p = clip({ mode: 'Static', value: 1 }, 4 * S, [{ id: 'e', kind: 'blur', enabled: true, params: { radius: structuredClone(radius) } }])
    applySplitLayer(p, seededGen(100), 'v', 2 * S, false)
    expectPlaysAsBefore(radius, root(p).tracks[0].layers, (l) => l.effects[0].params.radius)
  })

  it('Delete start keeps what the surviving end plays', () => {
    const opacity = track(key('k0', 0, 0), key('k1', 4 * S, 1))
    const p = clip(structuredClone(opacity))
    applyRippleDeletePart(p, seededGen(100), ['v'], 1_500_000, 'start', false)
    const [kept] = root(p).tracks[0].layers
    for (let t = 0; t <= 2_500_000; t += 250_000) expect(at(opacityOf(kept), t)).toBe(at(opacity, 1_500_000 + t))
  })
})
