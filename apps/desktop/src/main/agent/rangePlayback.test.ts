import { describe, expect, it } from 'vitest'
import { produce } from 'immer'
import { recordPlayback, replay } from './rangePlayback'
import { createActor } from '../state/actor'
import { blankProject, rootComposition, type Layer, type MediaItem, type Project } from '../state/model'
import { seededGen } from '../state/ids'
import { applyAddLayer, colorParams, textParamsDefault } from '../state/mutations/add'
import { audioParams, imageOverlayParams, mediaItemTemplate, videoClipParams } from '../state/mutations/media'
import { motifLayerParams } from '../state/mutations/motif'
import { applySplitLayer } from '../state/mutations/split'
import { applyRippleDeletePart } from '../state/mutations/ripple'
import { applyTrimLayer } from '../state/mutations/trim'
import { applyGroupsCreate } from '../state/mutations/groups'
import { diffProjects } from '../state/reviewDiff'
import { diffRanges } from '../state/reviewRanges'

const MEDIA = '00000000-0000-0000-0000-0000000000cc'
const S = 1_000_000
const key = (t_us: number, value: number) =>
  ({ id: `k${t_us}`, t_us, value, in: { x: 0, y: 0 }, out: { x: 1, y: 1 }, continuity: 'Smooth', segment: { kind: 'Linear' } })

/** One 8 s clip at [0, 8 s) whose opacity fades in over [5 s, 6 s) — keyframes
 *  stored from the layer's start, as the model keeps them — under an actor. */
function setup() {
  const ids = seededGen()
  const p = blankProject(ids, 'playback')
  p.media_pool[MEDIA] = mediaItemTemplate(MEDIA, 'Video', 10 * S)
  const clip = applyAddLayer(p, ids, rootComposition(p).tracks[0]!.id, videoClipParams(MEDIA, 0, 8 * S), 0, 8 * S)
  ;(rootComposition(p).tracks[0]!.layers[0]!.params as unknown as { opacity: unknown }).opacity =
    { mode: 'Keyframed', value: [key(5 * S, 0), key(6 * S, 1)], extrapolate: { before: 'Hold', after: 'Hold' } }
  const actor = createActor({ initial: p, idGen: ids, clock: () => '<TS>' })
  const mcp = (name: string, args: Record<string, unknown>) => {
    const r = actor.mcpCall(name, JSON.stringify(args))
    if (!r.ok) throw new Error(r.error.message)
  }
  const edit = (fn: (l: Layer) => void) => produce(actor.snapshot(), (d: Project) => { fn(rootComposition(d).tracks[0]!.layers[0]!) })
  return { actor, clip, mcp, edit, root: () => actor.snapshot().root_id }
}

describe('replay', () => {
  it('plays the same, in place, against the project it was recorded on', () => {
    const s = setup()
    const pb = recordPlayback(s.actor.snapshot(), s.root(), 5 * S, 6 * S)
    expect(replay(s.actor.snapshot(), pb)).toEqual({
      composition_id: s.root(), t_us: 5 * S, end_t_us: 6 * S, same: true, follows: { layer_id: s.clip, t_us: 5 * S, src_us: 5 * S },
    })
  })

  it('plays the same after a head trim outside the range, though the trim moved every keyframe', () => {
    const s = setup()
    const pb = recordPlayback(s.actor.snapshot(), s.root(), 5 * S, 6 * S)
    s.mcp('trim_layer', { layer_id: s.clip, edge: 'in', t_edge_us: S })
    expect(replay(s.actor.snapshot(), pb)).toMatchObject({ t_us: 5 * S, same: true })
  })

  it('plays differently when a keyframe inside the range changes', () => {
    const s = setup()
    const pb = recordPlayback(s.actor.snapshot(), s.root(), 5 * S, 6 * S)
    const next = s.edit((l) => { ((l.params as unknown as { opacity: { value: Array<{ value: number }> } }).opacity.value[1]!).value = 0.5 })
    expect(replay(next, pb)!.same).toBe(false)
  })

  it('ignores a layer’s label and lock, which play nothing, and reads its enabled flag and metadata, which do', () => {
    const s = setup()
    const pb = recordPlayback(s.actor.snapshot(), s.root(), 5 * S, 6 * S)
    expect(replay(s.edit((l) => { l.label = 'Interview'; l.locked = true }), pb)!.same).toBe(true)
    expect(replay(s.edit((l) => { l.enabled = false }), pb)!.same).toBe(false)
    expect(replay(s.edit((l) => { l.metadata = { caption_timing: [1] } }), pb)!.same).toBe(false)
  })

  it('moves with its content, and stays where it was recorded once that is gone', () => {
    const s = setup()
    const pb = recordPlayback(s.actor.snapshot(), s.root(), 5 * S, 6 * S)
    s.mcp('move_layers', { layer_ids: [s.clip], t_start_us: S, track_id: rootComposition(s.actor.snapshot()).tracks[0]!.id })
    expect(replay(s.actor.snapshot(), pb)).toMatchObject({ t_us: 6 * S, end_t_us: 7 * S, same: true, follows: { layer_id: s.clip, t_us: 6 * S } })
    s.mcp('delete_layers', { layer_ids: [s.clip] })
    expect(replay(s.actor.snapshot(), pb)).toEqual({ composition_id: s.root(), t_us: 5 * S, end_t_us: 6 * S, same: false, follows: null })
  })

  it('answers each project as it is, whichever it read before — as undo and redo swap them', () => {
    const s = setup()
    const pb = recordPlayback(s.actor.snapshot(), s.root(), 5 * S, 6 * S)
    const was = s.actor.snapshot()
    const off = s.edit((l) => { l.enabled = false })
    const renamed = s.edit((l) => { l.label = 'Interview' })
    for (const [p, same] of [[was, true], [off, false], [was, true], [renamed, true], [off, false]] as const)
      expect(replay(p, pb)!.same).toBe(same)
  })

  it('has no place once its composition is gone', () => {
    const s = setup()
    const pb = recordPlayback(s.actor.snapshot(), s.root(), 5 * S, 6 * S)
    const gone = produce(s.actor.snapshot(), (d: Project) => { delete d.compositions[d.root_id] })
    expect(replay(gone, pb)).toBeNull()
  })
})

/** One layer of each kind over [0, 6 s) on the root's first track; a tack on
 *  [2 s, 3 s) of it. Every half a cut below leaves is at least three text
 *  preset spans long, so a preset keeps its span. */
describe('a tack anchors to content, not to layer ids', () => {
  const AUDIO = '00000000-0000-0000-0000-0000000000ad'
  const ramp = <T>(from: T, to: T) => ({ mode: 'Keyframed', value: [key(0, 0), key(6 * S, 1)].map((k, i) => ({ ...k, value: i ? to : from })), extrapolate: { before: 'Hold', after: 'Hold' } })
  const text = () => textParamsDefault('Title', { width: 1920, height: 1080 })
  const kinds: Record<string, () => Layer['params']> = {
    VideoClip: () => videoClipParams(MEDIA, 0, 6 * S),
    Audio: () => audioParams(AUDIO, 0, 6 * S),
    Color: () => colorParams({ r: 1, g: 2, b: 3, a: 255 }, 64, 64),
    /** Its colour changes across the whole layer, so every offset into it differs. */
    AnimatedColor: () => ({ ...colorParams({ r: 1, g: 2, b: 3, a: 255 }, 64, 64), color: ramp({ r: 0, g: 0, b: 0, a: 255 }, { r: 255, g: 255, b: 255, a: 255 }) }) as unknown as Layer['params'],
    Text: text,
    TextWithPresets: () => ({ ...text(), intro: 'SlideUp', outro: 'FadeOut' }) as Layer['params'],
    /** Its opacity rises across the whole layer, so every offset into it differs. */
    AnimatedText: () => ({ ...text(), opacity: ramp(0, 1) }) as unknown as Layer['params'],
  }
  /** Kinds whose content holds no clock of its own: no source, no keyframes,
   *  no preset at either end. */
  const unclocked = new Set(['Color', 'Text'])
  const RANGE: [number, number] = [2 * S, 3 * S]
  /** Inside the range, before it (the range then plays on the new right half), or after it. */
  const cuts = { inside: 2.5 * S, before: 1.5 * S, after: 4 * S }
  const removed = cuts.before

  function base(kind: () => Layer['params']) {
    const ids = seededGen()
    const p = blankProject(ids, 'content')
    p.media_pool[MEDIA] = mediaItemTemplate(MEDIA, 'Video', 60 * S)
    p.media_pool[AUDIO] = mediaItemTemplate(AUDIO, 'Audio', 60 * S)
    const id = applyAddLayer(p, ids, rootComposition(p).tracks[0]!.id, kind(), 0, 6 * S)
    return { p, id, ids }
  }
  function pair(kind: () => Layer['params'], edit: (d: Project, id: string) => void): { base: Project; current: Project } {
    const b = base(kind)
    return { base: b.p, current: produce(b.p, d => { edit(d, b.id) }) }
  }
  const tackAt = (before: Project, current: Project) => {
    const at = replay(current, recordPlayback(before, before.root_id, RANGE[0], RANGE[1]))!
    return { t_us: at.t_us, same: at.same }
  }
  const reviewMarks = (before: Project, current: Project) => diffRanges(before, current, { unreviewed: diffProjects(before, current), user: [] }).length > 0
  const without = (p: Project, id: string) => produce(p, d => { const t = rootComposition(d).tracks[0]!; t.layers = t.layers.filter(l => l.id !== id) })

  it('neither a tack nor Review reads a razor split as a change, whatever the kind and wherever the cut falls', () => {
    const verdicts: Record<string, unknown> = {}
    for (const [name, kind] of Object.entries(kinds)) for (const [where, cut] of Object.entries(cuts)) {
      const { base, current } = pair(kind, (d, id) => { applySplitLayer(d, seededGen(1000), id, cut, false) })
      verdicts[`${name} cut ${where}`] = { review_marks: reviewMarks(base, current), tack: tackAt(base, current) }
    }
    expect(verdicts).toEqual(Object.fromEntries(Object.keys(verdicts).map(k => [k, { review_marks: false, tack: { t_us: RANGE[0], same: true } }])))
  })

  it('after Delete start, a tack on the kept tail moves with its content and stays current', () => {
    const verdicts = Object.fromEntries(Object.entries(kinds).map(([name, kind]) => {
      const { base, current } = pair(kind, (d, id) => { applyRippleDeletePart(d, seededGen(1000), [id], removed, 'start', false) })
      return [name, tackAt(base, current)]
    }))
    // A layer whose content holds no clock plays the same at every offset, and
    // Delete start leaves it as a tail trim does (next case): it stays, and
    // plays there what it did.
    expect(verdicts).toEqual(Object.fromEntries(Object.keys(kinds).map(k => [k, { t_us: unclocked.has(k) ? RANGE[0] : RANGE[0] - removed, same: true }])))
  })

  it('cannot tell Delete start from a tail trim on a layer whose content holds no clock: both leave the same layer', () => {
    for (const name of unclocked) {
      const deleted = pair(kinds[name]!, (d, id) => { applyRippleDeletePart(d, seededGen(1000), [id], removed, 'start', false) })
      const trimmed = pair(kinds[name]!, (d, id) => { applyTrimLayer(d, id, 'Out', 6 * S - removed, false) })
      expect(rootComposition(deleted.current).tracks[0]!.layers, name).toEqual(rootComposition(trimmed.current).tracks[0]!.layers)
    }
  })

  it('stays in place and current through a head or tail trim outside its range, whatever the kind', () => {
    const verdicts: Record<string, unknown> = {}
    for (const [name, kind] of Object.entries(kinds)) for (const [edge, to] of [['In', removed], ['Out', 6 * S - removed]] as const) {
      const { base, current } = pair(kind, (d, id) => { applyTrimLayer(d, id, edge, to, false) })
      verdicts[`${name} trim ${edge}`] = tackAt(base, current)
    }
    expect(verdicts).toEqual(Object.fromEntries(Object.keys(verdicts).map(k => [k, { t_us: RANGE[0], same: true }])))
  })

  it('reads the same once an edit is undone, and once a second edit reverses it', () => {
    const s = setup()
    const pb = recordPlayback(s.actor.snapshot(), s.root(), 5 * S, 6 * S)
    const track = rootComposition(s.actor.snapshot()).tracks[0]!.id
    s.mcp('split_layer', { layer_id: s.clip, t_cut_us: [5.5 * S] })
    s.mcp('update_layer_params', { layer_id: s.clip, patch: { kind: 'VideoClip', flip_h: true } })
    expect(replay(s.actor.snapshot(), pb)!.same).toBe(false)
    s.mcp('undo', {}); s.mcp('undo', {})
    expect(replay(s.actor.snapshot(), pb)).toMatchObject({ t_us: 5 * S, same: true })
    // A move away and a move back make new objects: only the content is the same.
    s.mcp('move_layers', { layer_ids: [s.clip], t_start_us: 3 * S, track_id: track })
    s.mcp('move_layers', { layer_ids: [s.clip], t_start_us: 0, track_id: track })
    expect(replay(s.actor.snapshot(), pb)).toMatchObject({ t_us: 5 * S, same: true })
  })

  it('follows a clip moved later past other content, and stays current', () => {
    const { p, id, ids } = base(kinds.VideoClip!)
    applyAddLayer(p, ids, rootComposition(p).tracks[0]!.id, colorParams({ r: 9, g: 9, b: 9, a: 255 }, 64, 64), 6 * S, 8 * S)
    const pb = recordPlayback(p, p.root_id, ...RANGE)
    const moved = produce(p, d => { const l = rootComposition(d).tracks[0]!.layers.find(x => x.id === id)!; l.t_start_us += 10 * S; l.t_end_us += 10 * S })
    expect(replay(moved, pb)).toMatchObject({ composition_id: p.root_id, t_us: RANGE[0] + 10 * S, same: true, follows: { layer_id: id } })
  })

  it('follows a clip into the Group it is moved into, and plays the same there', () => {
    const { p, id } = base(kinds.VideoClip!)
    const pb = recordPlayback(p, p.root_id, ...RANGE)
    let group = ''
    const grouped = produce(p, d => { group = applyGroupsCreate(d, seededGen(1000), [id], null).compositionId })
    expect(replay(grouped, pb)).toMatchObject({ composition_id: group, t_us: RANGE[0], same: true, follows: { layer_id: id } })
  })

  it('is outdated by the clip under it deleted, and stays where it was recorded', () => {
    const { p, id } = base(kinds.VideoClip!)
    const pb = recordPlayback(p, p.root_id, ...RANGE)
    expect(replay(without(p, id), pb)).toEqual({ composition_id: p.root_id, t_us: RANGE[0], end_t_us: RANGE[1], same: false, follows: null })
  })

  it('follows the nearest copy of its content once the clip it was recorded on is deleted', () => {
    // The far copy comes first on the track, so only distance picks the near one.
    const { p, ids } = base(kinds.VideoClip!)
    const track = rootComposition(p).tracks[0]!.id
    const original = applyAddLayer(p, ids, track, videoClipParams(MEDIA, 0, 6 * S), 20 * S, 26 * S)
    const near = applyAddLayer(p, ids, track, videoClipParams(MEDIA, 0, 6 * S), 28 * S, 34 * S)
    const pb = recordPlayback(p, p.root_id, 20 * S + RANGE[0], 20 * S + RANGE[1])
    expect(replay(without(p, original), pb)).toMatchObject({ t_us: 28 * S + RANGE[0], same: true, follows: { layer_id: near } })
  })

  it('reads no change from the only clip in its range moved to an empty track', () => {
    const { p, id } = base(kinds.VideoClip!)
    expect(rootComposition(p).tracks[1]!.layers).toEqual([])
    const pb = recordPlayback(p, p.root_id, ...RANGE)
    const moved = produce(p, d => {
      const [a, b] = rootComposition(d).tracks
      b!.layers.push(a!.layers.find(x => x.id === id)!)
      a!.layers = a!.layers.filter(x => x.id !== id)
    })
    expect(replay(moved, pb)).toMatchObject({ t_us: RANGE[0], same: true, follows: { layer_id: id } })
  })

  it('at a point over a Group, reads what the Group shows at that instant', () => {
    const { p, id } = base(kinds.VideoClip!)
    let group = ''
    const grouped = produce(p, d => { group = applyGroupsCreate(d, seededGen(1000), [id], null).compositionId })
    const pb = recordPlayback(grouped, grouped.root_id, RANGE[0], null)
    const flipped = produce(grouped, d => {
      const l = d.compositions[group]!.tracks.flatMap(t => t.layers).find(x => x.id === id)!
      if (l.params.kind !== 'VideoClip') throw new Error('fixture')
      l.params.flip_h = true
    })
    expect(replay(grouped, pb)!.same).toBe(true)
    expect(replay(flipped, pb)!.same).toBe(false)
  })
})

/** One layer over [0, 6 s) on the root's first track and a tack on [2 s, 3 s)
 *  of it, read by the tack and by Review alike. */
describe('a tack reads what a piece plays as Review does', () => {
  const AGAIN = '00000000-0000-0000-0000-0000000000a2'
  const IMAGE = '00000000-0000-0000-0000-0000000000ce'
  const HASH = 'a'.repeat(64), OTHER_HASH = 'b'.repeat(64)
  const RANGE: [number, number] = [2 * S, 3 * S]
  /** The tack's reading, and whether Review marks the root, where the tack is. */
  const verdict = (before: Project, current: Project) => {
    const at = replay(current, recordPlayback(before, before.root_id, ...RANGE))!
    return {
      review_marks: diffRanges(before, current, { unreviewed: diffProjects(before, current), user: [] }).some(r => r.composition_id === before.root_id),
      tack: { t_us: at.t_us, same: at.same, follows: at.follows?.layer_id ?? null },
    }
  }
  /** A clip of the picture file, holding `hash`, and the same file imported
   *  again holding `againHash`. */
  function imported(hash: string, againHash: string) {
    const ids = seededGen()
    const p = blankProject(ids, 'identity')
    p.media_pool[MEDIA] = { ...mediaItemTemplate(MEDIA, 'Video', 60 * S), file_hash_blake3: hash }
    p.media_pool[AGAIN] = { ...mediaItemTemplate(AGAIN, 'Video', 60 * S), file_hash_blake3: againHash }
    const id = applyAddLayer(p, ids, rootComposition(p).tracks[0]!.id, videoClipParams(MEDIA, 0, 6 * S), 0, 6 * S)
    return { p, id }
  }
  /** The clip deleted and placed again, where it was, from the second import. */
  const placedAgain = (d: Project, id: string) => {
    const track = rootComposition(d).tracks[0]!
    const was = track.layers.find(l => l.id === id)!
    track.layers = [{ ...was, id: 'placed-again', params: { ...was.params, media: AGAIN } as Layer['params'] }]
  }

  it('reads a clip placed again from a file imported twice as the same content, and follows it', () => {
    const { p, id } = imported(HASH, HASH)
    expect(verdict(p, produce(p, d => { placedAgain(d, id) })))
      .toEqual({ review_marks: false, tack: { t_us: RANGE[0], same: true, follows: 'placed-again' } })
  })

  it('reads a medium whose recorded bytes differ as playing differently', () => {
    const { p, id } = imported(HASH, HASH)
    expect(verdict(p, produce(p, d => { d.media_pool[MEDIA]!.file_hash_blake3 = OTHER_HASH })))
      .toEqual({ review_marks: true, tack: { t_us: RANGE[0], same: false, follows: id } })
  })

  it('reads a medium by its id while its hash is pending, and the hash landing as no change', () => {
    const unhashed = imported(`pending-${MEDIA}`, `pending-${AGAIN}`)
    const hashing = imported(`pending-${MEDIA}`, `pending-${AGAIN}`)
    const landed = imported(`pending-${MEDIA}`, `pending-${AGAIN}`)
    expect({
      'placed again, both pending': verdict(unhashed.p, produce(unhashed.p, d => { placedAgain(d, unhashed.id) })),
      'hash landed': verdict(hashing.p, produce(hashing.p, d => { d.media_pool[MEDIA]!.file_hash_blake3 = HASH })),
      'placed again, both hashed since': verdict(landed.p, produce(landed.p, d => {
        d.media_pool[MEDIA]!.file_hash_blake3 = HASH
        d.media_pool[AGAIN]!.file_hash_blake3 = HASH
        placedAgain(d, landed.id)
      })),
    }).toEqual({
      'placed again, both pending': { review_marks: true, tack: { t_us: RANGE[0], same: false, follows: null } },
      'hash landed': { review_marks: false, tack: { t_us: RANGE[0], same: true, follows: hashing.id } },
      'placed again, both hashed since': { review_marks: false, tack: { t_us: RANGE[0], same: true, follows: 'placed-again' } },
    })
  })

  it('reads a still image shown from another offset as the same picture where it was, an animated one as content that moved', () => {
    const read = (metadata: Partial<MediaItem['metadata']>) => {
      const ids = seededGen()
      const p = blankProject(ids, 'image')
      const item = mediaItemTemplate(IMAGE, 'Image', null)
      p.media_pool[IMAGE] = { ...item, metadata: { ...item.metadata, ...metadata } }
      const id = applyAddLayer(p, ids, rootComposition(p).tracks[0]!.id, imageOverlayParams(IMAGE), 0, 6 * S)
      return verdict(p, produce(p, d => {
        Object.assign(rootComposition(d).tracks[0]!.layers.find(l => l.id === id)!.params, { content_window: { in_us: S / 2, out_us: S / 2 + 6 * S } })
      }))
    }
    // The animation shows each frame half a second earlier: the tack moves
    // with it, and Review reads the slip.
    expect({ still: read({}), animated: read({ duration_us: 8 * S, video: { nb_frames: 80 } }) }).toMatchObject({
      still: { review_marks: false, tack: { t_us: RANGE[0], same: true } },
      animated: { review_marks: true, tack: { t_us: RANGE[0] - S / 2, same: true } },
    })
  })

  it('reads a Motif edited inside a Group as playing differently where the Group shows it', () => {
    const ids = seededGen()
    const p = blankProject(ids, 'motif')
    p.motifs.countdown = { uid: '00000000-0000-0000-0000-0000000000dd', revision: HASH, from: null }
    const motif = applyAddLayer(p, ids, rootComposition(p).tracks[0]!.id, motifLayerParams('countdown', {}), 0, 6 * S)
    applyGroupsCreate(p, ids, [motif], null)
    expect(verdict(p, produce(p, d => { d.motifs.countdown!.revision = OTHER_HASH })))
      .toMatchObject({ review_marks: true, tack: { t_us: RANGE[0], same: false } })
  })
})
