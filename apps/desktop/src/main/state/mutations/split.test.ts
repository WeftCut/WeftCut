// apps/desktop/src/main/state/mutations/split.test.ts
import { describe, it, expect } from 'vitest'
import { seededGen } from '../ids'
import { blankProject, type Layer, type LayerParams, type Marker, type Project, type Transition } from '../model'
import { validate } from '../validate'
import { applySplitLayer, applySplitLinked } from './split'
import { audioParams, imageOverlayParams, mediaItemTemplate, videoClipParams } from './media'
import { textParamsDefault } from './add'
import { markerHibernating } from '../summary'
import { applyLinksCreate } from './links'
import { isCommandFailure } from '../errors'
import { group, groupedProject, root } from '../__tests__/fixtures/project'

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
  it('splitTrackHalf retains left keyframes and collapses an emptied right half to Static at the boundary value', () => {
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
    // LEFT keeps keyframes with t <= 400_000 → both retained, still Keyframed.
    expect(left.kind === 'Color' && left.color.mode).toBe('Keyframed')
    expect(left.kind === 'Color' && (left.color.mode === 'Keyframed' ? left.color.value.length : -1)).toBe(2)
    // RIGHT keeps t > 400_000 → none → collapses to Static at the LAST keyframe value (r:20).
    expect(right.kind === 'Color' && JSON.stringify(right.color)).toBe(JSON.stringify({ mode: 'Static', value: { r: 20, g: 0, b: 0, a: 255 } }))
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
