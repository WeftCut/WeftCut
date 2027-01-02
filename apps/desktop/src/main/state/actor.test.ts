// apps/desktop/src/main/state/actor.test.ts
import { describe, it, expect } from 'vitest'
import { seededGen } from './ids'
import { blankProject } from './model'
import type { Project } from './model'
import { applyAddLayer, applyAddMarker, colorParams } from './mutations/add'
import { mediaItemTemplate, videoClipParams } from './mutations/media'
import { createActor, type ActorHandle, type ActorLogEntry, type DispatchResult } from './actor'
import { group, groupedProject, root, withGroup } from './__tests__/fixtures/project'
import { resolveAnimated } from '../../renderer/render/animated'

function fresh() {
  const idGen = seededGen()
  const initial = blankProject(idGen, 'replay') // ids 1-4
  const actor = createActor({ initial, idGen, clock: () => '<TS>' })
  return { actor, idGen, aRoll: root(initial).tracks[0].id, bRoll: root(initial).tracks[1].id }
}

describe('actor commit pipeline', () => {
  it('guards recorded, unrecorded and history writes at the core boundary', () => {
    const idGen = seededGen();
    const initial = blankProject(idGen, 'export');
    let locked = false;
    const actor = createActor({initial,idGen,assertWritable:()=>{if(locked) throw new Error('ExportInProgress');}});
    actor.dispatch('add_layer',{track:root(initial).tracks[0].id,kind:'color',t_start_us:0,t_end_us:1_000_000});
    const before = actor.snapshot();
    const historyBefore = actor.historyStatus();
    const checkpointsBefore = actor.listCheckpoints();
    locked = true;
    for (const write of [
      () => actor.dispatch('add_layer',{track:root(initial).tracks[1].id,kind:'color',t_start_us:0,t_end_us:1_000_000}),
      () => actor.dispatch('update_track_flags',{track:root(initial).tracks[0].id,patch:{enabled:false}}),
      () => actor.dispatch('undo',{}), () => actor.replaceState(initial), () => actor.checkpoint('blocked'),
    ]) expect(write).toThrow('ExportInProgress');
    expect(actor.snapshot()).toBe(before);
    expect(actor.historyStatus()).toEqual(historyBefore);
    expect(actor.listCheckpoints()).toEqual(checkpointsBefore);
  });
  it('seeds the initial history entry with one id (#5); first add_layer is #6', () => {
    const { actor, aRoll } = fresh()
    const r = actor.dispatch('add_layer', { track: aRoll, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    expect(r).toEqual({ ok: true, value: '00000000-0000-0000-0000-000000000006' })
  })

  it('rejects an overlapping add via ValidationFailed and leaves state + history untouched', () => {
    const { actor, aRoll } = fresh()
    actor.dispatch('add_layer', { track: aRoll, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    const before = actor.snapshot()
    const r = actor.dispatch('add_layer', { track: aRoll, kind: 'color', t_start_us: 500_000, t_end_us: 1_500_000 })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.error).toBe('ValidationFailed')
    expect(root(actor.snapshot()).tracks[0].layers).toHaveLength(1) // unchanged
    expect(actor.historyStatus().len).toBe(before ? 2 : 2) // only the seed + 1 successful add
  })

  it('undo/redo move the snapshot and report boundaries', () => {
    const { actor, aRoll } = fresh()
    actor.dispatch('add_layer', { track: aRoll, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(root(actor.snapshot()).tracks[0].layers).toHaveLength(0)
    expect(actor.dispatch('undo', {})).toEqual({ ok: false, error: { error: 'NothingToUndo' } })
    expect(actor.dispatch('redo', {}).ok).toBe(true)
    expect(root(actor.snapshot()).tracks[0].layers).toHaveLength(1)
  })

  it('emits a ChangeEvent on each successful commit', () => {
    const { actor, aRoll } = fresh()
    const events: string[] = []
    actor.subscribe((e) => events.push(e.summary))
    actor.dispatch('add_layer', { track: aRoll, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    expect(events.length).toBe(1)
  })

  it('lock blocks undo with HistoryLocked', () => {
    const { actor, aRoll } = fresh()
    actor.dispatch('add_layer', { track: aRoll, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    actor.lockHistory('agent')
    expect(actor.dispatch('undo', {})).toEqual({ ok: false, error: { error: 'HistoryLocked', reason: 'agent' } })
  })

  it("the lock's holder may still revert: holderMay decides per call", () => {
    const { actor, aRoll } = fresh()
    actor.dispatch('add_layer', { track: aRoll, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    actor.dispatch('add_layer', { track: aRoll, kind: 'color', t_start_us: 1_000_000, t_end_us: 2_000_000 })
    let holder = true
    actor.lockHistory('agent', () => holder)
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    holder = false
    expect(actor.dispatch('undo', {})).toEqual({ ok: false, error: { error: 'HistoryLocked', reason: 'agent' } })
    actor.unlockHistory()
    expect(actor.dispatch('undo', {}).ok).toBe(true)
  })
})

describe('dispatch: split + links', () => {
  it('split_layer_multi splits at every cut in ONE commit (one undo reverts all), returns segment ids', () => {
    const idGen = seededGen()
    const initial = blankProject(idGen, 'd')
    const a = root(initial).tracks[0].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const VID = '00000000-0000-0000-0000-0000000000cc'
    actor.dispatch('add_media', { id: VID, kind: 'Video', duration_us: 6_000_000 })
    const add = actor.dispatch('add_layer', { track: a, kind: 'video', media: VID, src_in_us: 0, src_out_us: 6_000_000, t_start_us: 0, t_end_us: 6_000_000 })
    const layer = (add as { ok: true; value: unknown }).value as string
    const before = JSON.stringify(actor.snapshot())
    const lenBefore = actor.historyStatus().len
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [2_000_000, 4_000_000], drop_short_us: null })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect((r.value as string[]).length).toBe(3) // 2 cuts → 3 segments
    expect(actor.historyStatus().len - lenBefore).toBe(1) // ONE recorded commit
    const track = root(actor.snapshot()).tracks.find((t) => t.id === a)!
    expect(track.layers.map((l) => [l.t_start_us, l.t_end_us])).toEqual([[0, 2_000_000], [2_000_000, 4_000_000], [4_000_000, 6_000_000]])
    expect(actor.dispatch('undo', {}).ok).toBe(true) // single commit → one undo restores all
    expect(JSON.stringify(actor.snapshot())).toBe(before)
  })
  it('split_layer_multi with drop_short_us deletes sub-threshold segments in the same commit', () => {
    const idGen = seededGen()
    const initial = blankProject(idGen, 'd')
    const a = root(initial).tracks[0].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const VID = '00000000-0000-0000-0000-0000000000cc'
    actor.dispatch('add_media', { id: VID, kind: 'Video', duration_us: 6_000_000 })
    const add = actor.dispatch('add_layer', { track: a, kind: 'video', media: VID, src_in_us: 0, src_out_us: 6_000_000, t_start_us: 0, t_end_us: 6_000_000 })
    const layer = (add as { ok: true; value: unknown }).value as string
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [2_000_000, 2_300_000], drop_short_us: 500_000 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect((r.value as string[]).length).toBe(2) // the ~0.3s middle segment was dropped
    expect(root(actor.snapshot()).tracks.find((t) => t.id === a)!.layers).toHaveLength(2)
  })

  // discard_segments — the reviewer's "this take is bad" set, deleted inside the
  // split's own commit so the two halves of one gesture are one undo.
  /** A 6 s VideoClip filling the A-roll track: the fixture every discard case starts from. */
  function splittableClip() {
    const idGen = seededGen()
    const initial = blankProject(idGen, 'd')
    const track = root(initial).tracks[0].id
    const bRoll = root(initial).tracks[1].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const VID = '00000000-0000-0000-0000-0000000000cc'
    actor.dispatch('add_media', { id: VID, kind: 'Video', duration_us: 6_000_000 })
    const add = actor.dispatch('add_layer', { track, kind: 'video', media: VID, src_in_us: 0, src_out_us: 6_000_000, t_start_us: 0, t_end_us: 6_000_000 })
    return { actor, track, bRoll, layer: (add as { ok: true; value: unknown }).value as string }
  }
  const layersOf = (actor: ActorHandle, track: string) =>
    root(actor.snapshot()).tracks.find((t) => t.id === track)!.layers

  /** The clip with a 6 s Audio partner on the same track's audio lane, the two
   *  linked — the shape an auto-paired A/V import makes. `offsetUs` places the
   *  audio that much later on the timeline; it is a frame boundary. */
  function linkedPair(offsetUs = 0) {
    const base = splittableClip()
    const AUD = '00000000-0000-0000-0000-0000000000dd'
    base.actor.dispatch('add_media', { id: AUD, kind: 'Audio', duration_us: 6_000_000 })
    const addA = base.actor.dispatch('add_layer', { track: base.track, kind: 'audio', media: AUD,
      src_in_us: 0, src_out_us: 6_000_000, t_start_us: offsetUs, t_end_us: offsetUs + 6_000_000 })
    expect(addA.ok).toBe(true)
    const audio = (addA as { ok: true; value: unknown }).value as string
    expect(base.actor.dispatch('links_create', { layers: [base.layer, audio], reassign: false }).ok).toBe(true)
    return { ...base, audio }
  }
  /** Spans of one param kind on `track`, in timeline order — the video lane and
   *  the audio lane share a track, so every assertion has to name which. */
  const spansOfKind = (actor: ActorHandle, track: string, kind: 'VideoClip' | 'Audio') =>
    layersOf(actor, track).filter((l) => l.params.kind === kind)
      .map((l) => [l.t_start_us, l.t_end_us]).sort((x, y) => x[0] - y[0])

  it.each(['blade', 'mcp', 'multi'])('%s cuts linked A/V into independently movable links, with undo/redo', (channel) => {
    const { actor, track, layer, audio } = linkedPair()
    const before = actor.snapshot()
    const originalLink = root(before).links[0].id
    const result = channel === 'blade'
      ? actor.command('split_layer_linked', { layerId: layer, atTUs: 2_000_000, escapeLink: false })
      : channel === 'mcp'
        ? actor.mcpCall('split_layer', JSON.stringify({ layer_id: layer, t_cut_us: [2_000_000] }))
        : actor.dispatch('split_layer_multi', { layer, at_t_us_list: [2_000_000, 4_000_000] })
    expect(result.ok).toBe(true)
    const after = actor.snapshot()
    const links = root(after).links
    expect(links).toHaveLength(channel === 'multi' ? 3 : 2)
    expect(links.find((g) => g.id === originalLink)!.members).toEqual([layer, audio].sort())
    for (const link of links) {
      const members = layersOf(actor, track).filter((l) => link.members.includes(l.id))
      expect(members).toHaveLength(2)
      expect(members.map((l) => l.params.kind).sort()).toEqual(['Audio', 'VideoClip'])
      expect(members[0].t_start_us).toBe(members[1].t_start_us)
      expect(members[0].t_end_us).toBe(members[1].t_end_us)
    }
    if (channel === 'mcp' && result.ok && 'result' in result) {
      const response = JSON.parse(result.result.content[0].text)
      expect(response.layer_ids[0]).toBe(layer)
      expect(response.layer_ids).toHaveLength(2)
      expect(response.t_cut_us).toEqual([2_000_000])
    }
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(actor.snapshot()).toEqual(before)
    expect(actor.dispatch('redo', {}).ok).toBe(true)
    expect(actor.snapshot()).toEqual(after)
    const lastVideo = layersOf(actor, track).find((l) => l.params.kind === 'VideoClip' && l.t_end_us === 6_000_000)!
    const movingLink = links.find((g) => g.members.includes(lastVideo.id))!
    const stationary = layersOf(actor, track).filter((l) => !movingLink.members.includes(l.id))
    expect(actor.dispatch('move_layer', { layer: lastVideo.id, to_track: track, t_start_us: 7_000_000, escape_link: false }).ok).toBe(true)
    expect(layersOf(actor, track).filter((l) => !movingLink.members.includes(l.id))).toEqual(stationary)
    expect(layersOf(actor, track).filter((l) => movingLink.members.includes(l.id)).map((l) => l.t_start_us))
      .toEqual([7_000_000, 7_000_000])
  })

  it('split_layer_multi deletes the named segments in the split commit; one undo restores the pre-split layer', () => {
    const { actor, track, layer } = splittableClip()
    const before = JSON.stringify(actor.snapshot())
    const lenBefore = actor.historyStatus().len
    // Three cuts → four segments; the reviewer unchecked the second and the last.
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [1_000_000, 2_000_000, 4_000_000], discard_segments: [1, 3] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(actor.historyStatus().len - lenBefore).toBe(1) // split + two deletes = ONE entry
    // Exactly the unchecked spans are gone, and the survivors keep the bounds
    // the split gave them — a neighbour's removal moves nothing.
    expect(layersOf(actor, track).map((l) => [l.t_start_us, l.t_end_us])).toEqual([[0, 1_000_000], [2_000_000, 4_000_000]])
    expect(r.value as string[]).toEqual(layersOf(actor, track).map((l) => l.id))
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(JSON.stringify(actor.snapshot())).toBe(before)
  })

  /** `splittableClip` with a 0.5 s fade at each end and a mark anchored at each
   *  of `srcs` (source = timeline time on this clip). */
  function fadedClipWithMarks(srcs: number[]) {
    const base = splittableClip()
    expect(base.actor.dispatch('update_layer_params', { layer: base.layer, patch: { kind: 'VideoClip', fade_in_us: 500_000, fade_out_us: 500_000 } }).ok).toBe(true)
    const marks = srcs.map((src) => {
      const r = base.actor.dispatch('add_marker', { t_us: src, label: `at ${src}`, anchor: { layer: base.layer, src_us: src } })
      expect(r.ok).toBe(true)
      return (r as { ok: true; value: unknown }).value as string
    })
    return { ...base, marks }
  }
  const fadesOf = (actor: ActorHandle, id: string) => {
    const p = root(actor.snapshot()).tracks.flatMap((t) => t.layers).find((l) => l.id === id)!.params as { fade_in_us: number; fade_out_us: number }
    return [p.fade_in_us, p.fade_out_us]
  }
  const anchorOf = (actor: ActorHandle, mark: string) => root(actor.snapshot()).markers.find((m) => m.id === mark)?.anchor?.layer

  it('split_layer_multi with no discard cuts through: inner cuts drop the fades, and each mark follows the segment that shows it', () => {
    const { actor, layer, marks: [early, late] } = fadedClipWithMarks([3_000_000, 5_000_000])
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [2_000_000, 4_000_000] })
    expect(r.ok).toBe(true)
    const [s0, s1, s2] = (r as { ok: true; value: unknown }).value as string[]
    expect([fadesOf(actor, s0), fadesOf(actor, s1), fadesOf(actor, s2)]).toEqual([[500_000, 0], [0, 0], [0, 500_000]])
    expect([anchorOf(actor, early), anchorOf(actor, late)]).toEqual([s1, s2])
  })

  it('split_layer_multi with a discarded middle: only the clip’s own head fades in and its own tail fades out, and a mark inside the hole is kept, asleep on the clip', () => {
    // Segments [0,1) [1,2) [2,4) [4,6) s; the third is discarded. The cut
    // between the first two stays a cut, the two beside the hole become edges.
    const { actor, layer, marks: [inKept, inHole] } = fadedClipWithMarks([1_500_000, 3_000_000])
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [1_000_000, 2_000_000, 4_000_000], discard_segments: [2] })
    expect(r.ok).toBe(true)
    const [s0, s1, s3] = (r as { ok: true; value: unknown }).value as string[]
    expect(s0).toBe(layer)
    expect([fadesOf(actor, s0), fadesOf(actor, s1), fadesOf(actor, s3)]).toEqual([[500_000, 0], [0, 0], [0, 500_000]])
    expect(root(actor.snapshot()).markers.map((m) => m.id).sort()).toEqual([inKept, inHole].sort())
    expect([anchorOf(actor, inKept), anchorOf(actor, inHole)]).toEqual([s1, layer])
  })

  it('split_layer_multi with every cut beside a rippled-out segment, as Remove pauses sends it: no join fades', () => {
    // Segments [0,1) [1,2) [2,3) [3,4) [4,6) s; the second and fourth go.
    const { actor, layer } = fadedClipWithMarks([])
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [1_000_000, 2_000_000, 3_000_000, 4_000_000], discard_segments: [1, 3], ripple: true })
    expect(r.ok).toBe(true)
    const kept = (r as { ok: true; value: unknown }).value as string[]
    expect(kept.map((id) => fadesOf(actor, id))).toEqual([[500_000, 0], [0, 0], [0, 500_000]])
  })

  it('split_layer_multi that discards the clip’s head and tail leaves no fade on what survives', () => {
    // Segments [0,1) [1,3) [3,6) s; the first and last go.
    const { actor, layer } = fadedClipWithMarks([])
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [1_000_000, 3_000_000], discard_segments: [0, 2], ripple: true })
    expect(r.ok).toBe(true)
    const kept = (r as { ok: true; value: unknown }).value as string[]
    expect(kept.map((id) => fadesOf(actor, id))).toEqual([[0, 0]])
  })

  it('split_layer_multi: a middle piece with no key of its own plays the ramp it sits on, whichever order the cuts run in', () => {
    // Cuts at 2 s and 4 s on a 0 → 1 opacity ramp over 6 s. Cutting through
    // makes the 2 s cut first; a discarded tail makes the 4 s cut (an edge)
    // first; Remove pauses ripples that tail out.
    const ramp = { mode: 'Keyframed', extrapolate: { before: 'Hold', after: 'Hold' }, value: [0, 6_000_000].map((t_us, i) => (
      { id: `00000000-0000-0000-0000-0000000000f${i}`, t_us, value: i, in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' } })) }
    for (const [discard, ripple] of [[[], false], [[2], false], [[2], true]] as const) {
      const { actor, track, layer } = splittableClip()
      expect(actor.dispatch('update_layer_param_track', { layer, param_key: 'opacity', track: structuredClone(ramp) }).ok).toBe(true)
      expect(actor.dispatch('split_layer_multi', { layer, at_t_us_list: [2_000_000, 4_000_000], discard_segments: discard, ripple }).ok).toBe(true)
      const middle = layersOf(actor, track).find((l) => l.t_start_us === 2_000_000)!
      const opacity = (middle.params as { opacity: Parameters<typeof resolveAnimated>[0] }).opacity
      for (const t of [0, 500_000, 1_000_000, 2_000_000])
        expect(resolveAnimated(structuredClone(opacity), t, -1), `discard ${discard} ripple ${ripple} at ${t}`).toBeCloseTo((2_000_000 + t) / 6_000_000, 12)
    }
  })

  it('split_layer_multi of a text, through or beside a discarded segment: only the piece holding its head enters and only the piece holding its tail exits', () => {
    // The four shapes above, on a 6 s text: no discard; a discarded middle;
    // every cut beside a rippled-out segment (Remove pauses); head and tail discarded.
    const shapes: [number[], number[], boolean, [string | null, string | null][]][] = [
      [[2_000_000, 4_000_000], [], false, [['FadeIn', null], [null, null], [null, 'FadeOut']]],
      [[1_000_000, 2_000_000, 4_000_000], [2], false, [['FadeIn', null], [null, null], [null, 'FadeOut']]],
      [[1_000_000, 2_000_000, 3_000_000, 4_000_000], [1, 3], true, [['FadeIn', null], [null, null], [null, 'FadeOut']]],
      [[1_000_000, 3_000_000], [0, 2], true, [[null, null]]],
    ]
    for (const [cuts, discard, ripple, presets] of shapes) {
      const { actor, track } = splittableClip()
      const text = (actor.dispatch('add_layer', { track, kind: 'text', t_start_us: 6_000_000, t_end_us: 12_000_000 }) as { ok: true; value: unknown }).value as string
      expect(actor.dispatch('update_layer_params', { layer: text, patch: { kind: 'Text', intro: 'FadeIn', outro: 'FadeOut' } }).ok).toBe(true)
      const r = actor.dispatch('split_layer_multi', { layer: text, at_t_us_list: cuts.map((t) => 6_000_000 + t), discard_segments: discard, ripple })
      expect(r.ok).toBe(true)
      const kept = (r as { ok: true; value: unknown }).value as string[]
      const params = kept.map((id) => layersOf(actor, track).find((l) => l.id === id)!.params as { intro: string | null; outro: string | null })
      expect(params.map((q) => [q.intro, q.outro])).toEqual(presets)
    }
  })

  it('split_layer_multi deletes a segment that is both short and discarded exactly once', () => {
    const { actor, track, layer } = splittableClip()
    // The 0.3 s sliver between the two cuts is segment 1: under the length floor
    // AND unchecked. Two reasons to go, one delete — a second would throw
    // LayerNotFound and fail the whole dispatch.
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [2_000_000, 2_300_000], drop_short_us: 500_000, discard_segments: [1] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value as string[]).toHaveLength(2)
    expect(layersOf(actor, track).map((l) => [l.t_start_us, l.t_end_us])).toEqual([[0, 2_000_000], [2_300_000, 6_000_000]])
  })

  it('split_layer_multi maps a discard index past a collapsed cut onto the segment that carries it', () => {
    const { actor, track, layer } = splittableClip()
    // The middle cut repeats the first, so it is skipped and the four segments
    // the caller counted off the list are three on the timeline. Index 2 still
    // names the span the caller meant, [2s, 4s) — not whatever happens to sit
    // third in the array the splits returned.
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [2_000_000, 2_000_000, 4_000_000], discard_segments: [2] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(layersOf(actor, track).map((l) => [l.t_start_us, l.t_end_us])).toEqual([[0, 2_000_000], [4_000_000, 6_000_000]])
  })

  // Fan-out of the two deletes: a rejected take takes the link pieces its own
  // split produced with it. `delete_layers` stays local; this is the shot-apply's
  // reach, and its shape is OVERLAP with the rejected span.
  it('split_layer_multi discard deletes the paired audio piece of each discarded segment and keeps the kept ones', () => {
    const { actor, track, layer } = linkedPair()
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [1_000_000, 2_000_000, 4_000_000], discard_segments: [1, 3] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(spansOfKind(actor, track, 'VideoClip')).toEqual([[0, 1_000_000], [2_000_000, 4_000_000]])
    // The audio was split in lockstep, so every piece answers to a segment: the
    // two under a discarded one are gone, the two under a kept one are intact.
    expect(spansOfKind(actor, track, 'Audio')).toEqual([[0, 1_000_000], [2_000_000, 4_000_000]])
  })

  it('split_layer_multi drop_short_us deletes the paired audio sliver with the short segment', () => {
    const { actor, track, layer } = linkedPair()
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [2_000_000, 2_300_000], drop_short_us: 500_000 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(spansOfKind(actor, track, 'VideoClip')).toEqual([[0, 2_000_000], [2_300_000, 6_000_000]])
    expect(spansOfKind(actor, track, 'Audio')).toEqual([[0, 2_000_000], [2_300_000, 6_000_000]])
  })

  it('split_layer_multi fans out to an OFFSET partner: overlap, not an exact co-span, is the test', () => {
    const { actor, track, layer } = linkedPair(66_667) // audio placed two frames late
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [2_000_000, 4_000_000], discard_segments: [0] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(spansOfKind(actor, track, 'VideoClip')).toEqual([[2_000_000, 4_000_000], [4_000_000, 6_000_000]])
    // The first audio piece starts two frames after the discarded segment does, so
    // it shares no edge with it and still travels; the two later pieces sit off the
    // discarded span entirely (half-open — the abutting one does not count).
    expect(spansOfKind(actor, track, 'Audio')).toEqual([[2_000_000, 4_000_000], [4_000_000, 6_066_667]])
  })

  it('split_layer_multi leaves a bundle member wholly inside a KEPT segment in place, still linked', () => {
    const { actor, track, bRoll, layer } = splittableClip()
    // A manual scene bundle rather than an A/V pair: a lower-third over the
    // middle of the clip, spanning no cut, so the split never touches it.
    const addC = actor.dispatch('add_layer', { track: bRoll, kind: 'color', t_start_us: 2_500_000, t_end_us: 3_500_000 })
    expect(addC.ok).toBe(true)
    const third = (addC as { ok: true; value: unknown }).value as string
    expect(actor.dispatch('links_create', { layers: [layer, third], reassign: false }).ok).toBe(true)
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [1_000_000, 2_000_000, 4_000_000], discard_segments: [1, 3] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(spansOfKind(actor, track, 'VideoClip')).toEqual([[0, 1_000_000], [2_000_000, 4_000_000]])
    expect(layersOf(actor, bRoll).map((l) => [l.id, l.t_start_us, l.t_end_us])).toEqual([[third, 2_500_000, 3_500_000]])
    expect(root(actor.snapshot()).links[0].members).toContain(third)
  })

  it('split_layer_multi fan-out never reaches another TARGET segment', () => {
    const { actor, track, layer } = linkedPair()
    // Each segment has its own link. Only the discarded segment's audio may go.
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [2_000_000, 4_000_000], discard_segments: [1] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value as string[]).toHaveLength(2)
    expect(spansOfKind(actor, track, 'VideoClip')).toEqual([[0, 2_000_000], [4_000_000, 6_000_000]])
    expect(spansOfKind(actor, track, 'Audio')).toEqual([[0, 2_000_000], [4_000_000, 6_000_000]])
  })

  it('split_layer_multi on the audio member cuts both members on the same frames, so the hole takes exactly its picture', () => {
    const { actor, track, audio } = linkedPair()
    // The AUDIO is the target, asked to cut between frames; both cuts resolve to
    // the nearest 30 fps frame (38 and 90) for picture and sound alike, so the
    // kept pieces abut the discarded span rather than lapping into it.
    const r = actor.dispatch('split_layer_multi', { layer: audio, at_t_us_list: [1_253_151, 2_993_197], discard_segments: [1] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(spansOfKind(actor, track, 'VideoClip')).toEqual([[0, 1_266_667], [3_000_000, 6_000_000]])
    expect(spansOfKind(actor, track, 'Audio')).toEqual([[0, 1_266_667], [3_000_000, 6_000_000]])
  })

  it('split_layer_multi fan-out rides the split commit: one undo restores the audio too', () => {
    const { actor, layer } = linkedPair()
    const before = JSON.stringify(actor.snapshot())
    const lenBefore = actor.historyStatus().len
    expect(actor.dispatch('split_layer_multi', { layer, at_t_us_list: [1_000_000, 2_000_000, 4_000_000], discard_segments: [1, 3] }).ok).toBe(true)
    expect(actor.historyStatus().len - lenBefore).toBe(1) // split + video deletes + audio deletes
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(JSON.stringify(actor.snapshot())).toBe(before)
  })

  it.each([
    ['names every segment', [0, 1, 2]],
    ['runs past the last segment', [3]],
    ['names one segment twice', [1, 1]],
    ['is not a whole number', [1.5]],
    ['is negative', [-1]],
    ['is not an array at all', 'nope'],
  ])('split_layer_multi refuses a discard set that %s, and writes nothing', (_name, discard) => {
    const { actor, layer } = splittableClip()
    const before = JSON.stringify(actor.snapshot())
    const lenBefore = actor.historyStatus().len
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [2_000_000, 4_000_000], discard_segments: discard })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toMatchObject({ error: 'InvalidArgument', field: 'discard_segments' })
    expect((r.error as { detail: string }).detail.length).toBeGreaterThan(0)
    // The refusal lands before the commit opens: a split whose deletes turned
    // out to be unaskable is not a state an undo entry could describe.
    expect(actor.historyStatus().len - lenBefore).toBe(0)
    expect(JSON.stringify(actor.snapshot())).toBe(before)
  })

  it('split_layer_multi with a discard set still refuses a locked track, mutating nothing', () => {
    const { actor, track, layer } = splittableClip()
    expect(actor.dispatch('update_track_flags', { track, patch: { locked: true } }).ok).toBe(true)
    const before = JSON.stringify(actor.snapshot())
    const lenBefore = actor.historyStatus().len
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [2_000_000, 4_000_000], discard_segments: [1] })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.error).toBe('TrackLocked') // the split's own gate; a discard set is no way past it
    expect(actor.historyStatus().len - lenBefore).toBe(0)
    expect(JSON.stringify(actor.snapshot())).toBe(before)
  })

  it('split_layer_multi with a discard set still refuses a locked link member, mutating nothing', () => {
    const { actor, track, layer } = splittableClip()
    // A second clip on the same track's audio lane, linked to the video and
    // locked — the shape an auto-paired A/V import makes.
    const AUD = '00000000-0000-0000-0000-0000000000dd'
    actor.dispatch('add_media', { id: AUD, kind: 'Audio', duration_us: 6_000_000 })
    const addA = actor.dispatch('add_layer', { track, kind: 'audio', media: AUD, src_in_us: 0, src_out_us: 6_000_000, t_start_us: 0, t_end_us: 6_000_000 })
    const audio = (addA as { ok: true; value: unknown }).value as string
    expect(actor.dispatch('links_create', { layers: [layer, audio], reassign: false }).ok).toBe(true)
    expect(actor.dispatch('update_layer', { layer: audio, patch: { locked: true } }).ok).toBe(true)
    const before = JSON.stringify(actor.snapshot())
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [2_000_000, 4_000_000], discard_segments: [1] })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.error).toBe('LinkLockedMember')
    expect(JSON.stringify(actor.snapshot())).toBe(before)
  })

  // ripple — the rejects leave through applyRippleDeleteLayers instead of the
  // plain delete loop, so what they vacated closes inside the split's own commit
  // (docs/features.md#ripple-delete). The flag is off by default: everything
  // above still leaves holes.
  /** `splittableClip` over a COUNTING id generator — the refusal case is the one
   *  place the number of ids a rolled-back recipe spent is the assertion. */
  function countedClip() {
    const inner = seededGen()
    let minted = 0
    const idGen = () => { minted += 1; return inner() }
    const initial = blankProject(idGen, 'd')
    const track = root(initial).tracks[0].id
    const bRoll = root(initial).tracks[1].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const VID = '00000000-0000-0000-0000-0000000000cc'
    actor.dispatch('add_media', { id: VID, kind: 'Video', duration_us: 6_000_000 })
    const add = actor.dispatch('add_layer', { track, kind: 'video', media: VID, src_in_us: 0, src_out_us: 6_000_000, t_start_us: 0, t_end_us: 6_000_000 })
    return { actor, track, bRoll, layer: (add as { ok: true; value: unknown }).value as string, minted: () => minted }
  }

  it('split_layer_multi with ripple abuts the kept segments and moves the paired audio in lockstep', () => {
    const { actor, track, layer } = linkedPair()
    const before = JSON.stringify(actor.snapshot())
    const lenBefore = actor.historyStatus().len
    // Three cuts → four segments; the head and the tail are thrown away. Their
    // audio goes with them through the same fan-out the plain discard uses, and
    // the two survivors close up against 0 instead of sitting where they were.
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [1_000_000, 2_000_000, 4_000_000], discard_segments: [0, 3], ripple: true })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(spansOfKind(actor, track, 'VideoClip')).toEqual([[0, 1_000_000], [1_000_000, 3_000_000]])
    expect(spansOfKind(actor, track, 'Audio')).toEqual([[0, 1_000_000], [1_000_000, 3_000_000]])
    // Abutting is the point, so it is asserted as the relation and not only as
    // the numbers: every kept segment starts where the previous one ended.
    for (const kind of ['VideoClip', 'Audio'] as const) {
      const spans = spansOfKind(actor, track, kind)
      for (let i = 1; i < spans.length; i++) expect(spans[i][0]).toBe(spans[i - 1][1])
    }
    // Unchanged by the flag: the surviving target segments, in timeline order.
    expect(r.value as string[]).toEqual(layersOf(actor, track).filter((l) => l.params.kind === 'VideoClip').map((l) => l.id))
    // Split, two deletes, two fan-out deletes and the sweep are ONE entry, and
    // the row says the gaps were closed rather than merely that shots were cut.
    expect(actor.historyStatus().len - lenBefore).toBe(1)
    expect(actor.historyView(1).ops[0]).toMatchObject({ summary: 'Split clip and closed the gaps', label_key: 'history.layer.split_and_ripple' })
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(JSON.stringify(actor.snapshot())).toBe(before)
  })

  it('split_layer_multi with ripple closes the hole a drop_short_us sliver leaves too', () => {
    const { actor, track, layer } = splittableClip()
    // The 0.3 s sliver between the two cuts is under the floor; with the ripple
    // on, the tail does not merely lose its neighbour, it moves up to take the
    // space — the composition ends 0.3 s earlier than the clip did.
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [2_000_000, 2_300_000], drop_short_us: 500_000, ripple: true })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value as string[]).toHaveLength(2)
    expect(layersOf(actor, track).map((l) => [l.t_start_us, l.t_end_us])).toEqual([[0, 2_000_000], [2_000_000, 5_700_000]])
    expect(root(actor.snapshot()).duration_us).toBe(5_700_000)
  })

  it('split_layer_multi without ripple still leaves the holes open under the shot-split label', () => {
    const { actor, track, layer } = splittableClip()
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [1_000_000, 2_000_000, 4_000_000], discard_segments: [0, 3] })
    expect(r.ok).toBe(true)
    expect(layersOf(actor, track).map((l) => [l.t_start_us, l.t_end_us])).toEqual([[1_000_000, 2_000_000], [2_000_000, 4_000_000]])
    expect(actor.historyView(1).ops[0]).toMatchObject({ label_key: 'history.layer.split_by_shots' })
  })

  it('split_layer_multi with ripple names the layer standing in a discarded segment and leaves the clip unsplit', () => {
    const { actor, track, bRoll, layer, minted } = countedClip()
    // A lower third that starts half a second into the segment being thrown
    // away: the hole it would sit in has to be clean, so the ripple refuses and
    // says which layer is in the way.
    const addC = actor.dispatch('add_layer', { track: bRoll, kind: 'color', t_start_us: 500_000, t_end_us: 1_500_000 })
    expect(addC.ok).toBe(true)
    const third = (addC as { ok: true; value: unknown }).value as string
    const before = JSON.stringify(actor.snapshot())
    const lenBefore = actor.historyStatus().len
    const mintedBefore = minted()
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [1_000_000, 2_000_000, 4_000_000], discard_segments: [0], ripple: true })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toEqual({ error: 'RippleInsideHole', layer: third, hole: { s: 0, e: 1_000_000 } })
    // The refusal is the planner's and it is raised inside the recipe, so
    // produce discards the draft whole: the clip is one layer again, not three
    // segments missing a delete.
    expect(layersOf(actor, track).map((l) => [l.t_start_us, l.t_end_us])).toEqual([[0, 6_000_000]])
    expect(JSON.stringify(actor.snapshot())).toBe(before)
    expect(actor.historyStatus().len - lenBefore).toBe(0)
    // The plan can only be computed once the segments exist, so the splits run
    // first and their right-half ids are spent even though the rollback throws
    // the halves away: one per applied cut. No op_id joins them — commit mints
    // that after validate, which a thrown recipe never reaches.
    expect(minted() - mintedBefore).toBe(3)
  })

  it('split_layer_multi with ripple discards an INTERIOR segment of a LINKED clip and closes up behind it', () => {
    const { actor, track, layer } = linkedPair()
    const before = JSON.stringify(actor.snapshot())
    // Each segment has its own link; the planner lets the pieces after the
    // discarded segment close up, each V/A pair in lockstep.
    // This is the pause cut's shape: a middle slice out, the rest tightens.
    const r = actor.dispatch('split_layer_multi', { layer, at_t_us_list: [1_000_000, 2_000_000, 4_000_000], discard_segments: [1, 3], ripple: true })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(spansOfKind(actor, track, 'VideoClip')).toEqual([[0, 1_000_000], [1_000_000, 3_000_000]])
    expect(spansOfKind(actor, track, 'Audio')).toEqual([[0, 1_000_000], [1_000_000, 3_000_000]])
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(JSON.stringify(actor.snapshot())).toBe(before)
  })

  it('add_markers drops every marker in ONE commit (one undo reverts all)', () => {
    const idGen = seededGen()
    const initial = blankProject(idGen, 'd')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const before = JSON.stringify(actor.snapshot())
    const r = actor.dispatch('add_markers', { markers: [{ t_us: 2_000_000, label: 'Cut 1' }, { t_us: 4_000_000, label: 'Cut 2' }] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect((r.value as string[]).length).toBe(2)
    expect(root(actor.snapshot()).markers.map((m) => m.t_us)).toEqual([2_000_000, 4_000_000])
    expect(actor.dispatch('undo', {}).ok).toBe(true) // single commit → one undo
    expect(JSON.stringify(actor.snapshot())).toBe(before)
  })
  it('links_create with < 2 layers returns a LinkCreateNeedsTwoLayers error', () => {
    const idGen = seededGen()
    const initial = blankProject(idGen, 'd')
    const a = root(initial).tracks[0].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const l1 = actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    const l1v = (l1 as { ok: true; value: unknown }).value
    const g = actor.dispatch('links_create', { layers: [l1v], reassign: false })
    expect(g.ok).toBe(false)
    expect(g.ok === false && g.error.error).toBe('LinkCreateNeedsTwoLayers')
  })
})

describe('dispatch: link-membership family', () => {
  function setup() {
    const idGen = seededGen(); const initial = blankProject(idGen, 'g'); const a = root(initial).tracks[0].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const mk = (t0: number, t1: number) => (actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: t0, t_end_us: t1 }) as { ok: true; value: string }).value
    return { actor, mk }
  }
  it('add_members then remove_members (auto-dissolve below 2)', () => {
    const { actor, mk } = setup()
    const l1 = mk(0, 1_000_000), l2 = mk(2_000_000, 3_000_000), l3 = mk(4_000_000, 5_000_000)
    const g = (actor.dispatch('links_create', { layers: [l1, l2] }) as { ok: true; value: string }).value
    expect(actor.dispatch('links_add_members', { link: g, layers: [l3] }).ok).toBe(true)
    expect(root(actor.snapshot()).links[0].members).toEqual([l1, l2, l3].sort())
    expect(actor.dispatch('links_remove_members', { link: g, layers: [l2, l3] }).ok).toBe(true)
    expect(root(actor.snapshot()).links.length).toBe(0) // dropped below 2 → auto-dissolved
  })
  it('dissolve', () => {
    const { actor, mk } = setup()
    const l1 = mk(0, 1_000_000), l2 = mk(2_000_000, 3_000_000)
    const g = (actor.dispatch('links_create', { layers: [l1, l2] }) as { ok: true; value: string }).value
    expect(actor.dispatch('links_dissolve', { link: g }).ok).toBe(true)
    expect(root(actor.snapshot()).links.length).toBe(0)
  })
})

describe('dispatch: update_marker + remove_marker', () => {
  it('updates then removes a marker', () => {
    const idGen = seededGen(); const initial = blankProject(idGen, 'm')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const m = (actor.dispatch('add_marker', { t_us: 1_000_000 }) as { ok: true; value: string }).value
    expect(actor.dispatch('update_marker', { marker: m, patch: { label: 'chapter', end_t_us: 2_000_000 } }).ok).toBe(true)
    const snap = actor.snapshot()
    expect(root(snap).markers[0].label).toBe('chapter'); expect(root(snap).markers[0].end_t_us).toBe(2_000_000)
    expect(actor.dispatch('remove_marker', { marker: m }).ok).toBe(true)
    expect(root(actor.snapshot()).markers.length).toBe(0)
  })
})

describe('dispatch: update_layer + fit_composition_to_layers', () => {
  it('update_layer patches the name and the lock; a null label clears the name', () => {
    const idGen = seededGen(); const initial = blankProject(idGen, 'd'); const a = root(initial).tracks[0].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const l = actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    expect(l.ok).toBe(true)
    const lid = (l as { ok: true; value: unknown }).value as string
    const layerOf = () => root(actor.snapshot()).tracks.flatMap((t) => t.layers).find((x) => x.id === lid)!
    expect(actor.dispatch('update_layer', { layer: lid, patch: { label: 'x' } }).ok).toBe(true)
    expect(layerOf()).toMatchObject({ label: 'x', t_start_us: 0, t_end_us: 1_000_000 })
    expect(actor.dispatch('update_layer', { layer: lid, patch: { label: null } }).ok).toBe(true)
    expect(layerOf().label).toBeNull()
    expect(actor.dispatch('update_layer', { layer: lid, patch: { locked: true } }).ok).toBe(true)
    expect(layerOf().locked).toBe(true)
  })
})

describe('dispatch: update_track_flags (unrecorded)', () => {
  it('locks a track; later update_layer on it is TrackLocked', () => {
    const idGen = seededGen(); const initial = blankProject(idGen, 't'); const a = root(initial).tracks[0].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const l = (actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 }) as { ok: true; value: string }).value
    expect(actor.dispatch('update_track_flags', { track: a, patch: { locked: true } }).ok).toBe(true)
    expect(root(actor.snapshot()).tracks[0].locked).toBe(true)
    const r = actor.dispatch('update_layer', { layer: l, patch: { label: 'x' } })
    expect(r.ok).toBe(false); expect((r as { ok: false; error: { error: string } }).error.error).toBe('TrackLocked')
  })
  it('exclusive solo replaces siblings and clearing all solos survives undo without changing mutes', () => {
    const idGen = seededGen()
    const initial = blankProject(idGen, 'mix')
    const [a, b] = root(initial).tracks.map(t => t.id)
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    expect(actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 }).ok).toBe(true)
    const update = (track: string, patch: Record<string, boolean>) =>
      expect(actor.dispatch('update_track_flags', { track, patch }).ok).toBe(true)
    update(a, { muted: true, solo: true })
    update(b, { solo: true })
    expect(root(actor.snapshot()).tracks.slice(0, 2).map(t => t.solo)).toEqual([true, true])
    update(b, { exclusiveSolo: true, solo: true })
    expect(root(actor.snapshot()).tracks.slice(0, 2).map(t => t.solo)).toEqual([false, true])
    expect(actor.dispatch('update_role_flags', { role: 'music', patch: { solo: true, muted: true } }).ok).toBe(true)
    expect(actor.dispatch('clear_audio_solos', {}).ok).toBe(true)
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(root(actor.snapshot()).tracks.some(t => t.solo)).toBe(false)
    expect(root(actor.snapshot()).tracks[0].muted).toBe(true)
    expect(actor.snapshot().audio_roles.music).toMatchObject({ solo: false, muted: true })
  })
  it('mute persists across undo (unrecorded)', () => {
    const idGen = seededGen(); const initial = blankProject(idGen, 't'); const a = root(initial).tracks[0].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 2_000_000, t_end_us: 3_000_000 })
    actor.dispatch('update_track_flags', { track: a, patch: { muted: true } })
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(root(actor.snapshot()).tracks[0].muted).toBe(true) // unrecorded → survives undo
  })
  it('TrackNotFound for a missing track', () => {
    const idGen = seededGen(); const initial = blankProject(idGen, 't')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const r = actor.dispatch('update_track_flags', { track: '00000000-0000-0000-0000-000000000000', patch: { locked: true } })
    expect(r.ok).toBe(false); expect((r as { ok: false; error: { error: string } }).error.error).toBe('TrackNotFound')
  })
})

// A name is content, so unlike the flags above it RECORDS (docs/data-model.md#track).
// Read off the snapshot and the history view: what matters is what the lane is
// called afterwards, whether one Ctrl-Z takes the name back, and that the same
// undo leaves the eye and the lock exactly where the editor put them.
describe('dispatch: rename_track (recorded)', () => {
  function setup() {
    const idGen = seededGen(); const initial = blankProject(idGen, 'rename')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const extra = (actor.dispatch('add_track', { label: null }) as { ok: true; value: string }).value
    return { actor, aRoll: root(initial).tracks[0].id, extra }
  }
  type Actor = ReturnType<typeof createActor>
  const labelOf = (actor: Actor, track: string): string | null =>
    root(actor.snapshot()).tracks.find((t) => t.id === track)?.label ?? null
  const head = (actor: Actor) => actor.historyView(50).ops.at(-1)!

  it('records the name, and one undo takes it back — redo puts it on again', () => {
    const { actor, extra } = setup()
    const before = actor.historyStatus().len
    expect(actor.dispatch('rename_track', { track: extra, label: 'Titles' }).ok).toBe(true)
    expect(labelOf(actor, extra)).toBe('Titles')
    expect(actor.historyStatus().len).toBe(before + 1)
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(labelOf(actor, extra)).toBeNull()
    expect(actor.dispatch('redo', {}).ok).toBe(true)
    expect(labelOf(actor, extra)).toBe('Titles')
  })

  it('stores null for a cleared name, so the derived name comes back', () => {
    const { actor, extra } = setup()
    for (const cleared of [null, '', '   ', '\t\n']) {
      expect(actor.dispatch('rename_track', { track: extra, label: 'Titles' }).ok).toBe(true)
      expect(actor.dispatch('rename_track', { track: extra, label: cleared }).ok).toBe(true)
      // null, never '' — a blank in the project file is a name the display layer
      // would have to defend against.
      expect(labelOf(actor, extra), JSON.stringify(cleared)).toBeNull()
    }
  })

  it('trims a stored name, so no lane is named by its padding', () => {
    const { actor, extra } = setup()
    expect(actor.dispatch('rename_track', { track: extra, label: '  Titles  ' }).ok).toBe(true)
    expect(labelOf(actor, extra)).toBe('Titles')
  })

  // The reserved skeleton is not a special case to work around: a role is the
  // naming FALLBACK, so it neither blocks a rename nor survives one.
  it('renames a reserved A-roll lane, and clearing hands it back to its role', () => {
    const { actor, aRoll } = setup()
    expect(actor.dispatch('rename_track', { track: aRoll, label: 'Interview' }).ok).toBe(true)
    expect(labelOf(actor, aRoll)).toBe('Interview')
    expect(root(actor.snapshot()).tracks[0].role).toBe('ARoll') // the stamp is untouched
    expect(actor.dispatch('rename_track', { track: aRoll, label: null }).ok).toBe(true)
    expect(labelOf(actor, aRoll)).toBeNull()
  })

  it('TrackNotFound for an id the project does not hold', () => {
    const { actor } = setup()
    const before = actor.historyStatus().len
    const r = actor.dispatch('rename_track', { track: '00000000-0000-0000-0000-000000000000', label: 'x' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.error).toBe('TrackNotFound')
    expect(actor.historyStatus().len).toBe(before)
  })

  // The unrecorded-channel guarantee, from the other side: undoing an EDIT must
  // not reveal a lane the editor hid or unlock one they locked.
  it('leaves the eye and the lock as the editor set them when the rename is undone', () => {
    const { actor, extra } = setup()
    expect(actor.dispatch('rename_track', { track: extra, label: 'Titles' }).ok).toBe(true)
    expect(actor.dispatch('update_track_flags', { track: extra, patch: { enabled: false, locked: true } }).ok).toBe(true)
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    const lane = root(actor.snapshot()).tracks.find((t) => t.id === extra)!
    expect(lane.label).toBeNull()
    expect([lane.enabled, lane.locked]).toEqual([false, true])
  })

  it('names the renamed lane in the history row, derived name included', () => {
    const { actor, aRoll, extra } = setup()
    actor.dispatch('rename_track', { track: extra, label: 'Titles' })
    expect(head(actor)).toMatchObject({
      summary: 'Renamed track', label_key: 'history.track.rename',
      affected: [{ kind: 'Track', id: extra }], entity_labels: [{ text: 'Titles' }],
    })
    // Cleared back to a derived name, the row travels the KEY the header would
    // render — main holds no locale bundle, so it cannot name the lane itself.
    actor.dispatch('rename_track', { track: extra, label: '' })
    expect(head(actor).entity_labels).toEqual([{ label_key: 'tracks.positional', label_args: { n: 3 } }])
    actor.dispatch('rename_track', { track: aRoll, label: 'Interview' })
    actor.dispatch('rename_track', { track: aRoll, label: null })
    expect(head(actor).entity_labels).toEqual([{ label_key: 'tracks.roles.a-roll' }])
  })

  // The commit-wide no-op guard covers this: re-typing the name a lane already
  // has must not spend an undo slot the editor would then have to press twice.
  it('records nothing when the name it commits is the one already stored', () => {
    const { actor, aRoll, extra } = setup()
    expect(actor.dispatch('rename_track', { track: extra, label: 'Titles' }).ok).toBe(true)
    const after = actor.historyStatus().len
    expect(actor.dispatch('rename_track', { track: extra, label: '  Titles  ' }).ok).toBe(true)
    expect(actor.dispatch('rename_track', { track: aRoll, label: null }).ok).toBe(true) // already derived
    expect(actor.historyStatus().len).toBe(after)
  })
})

describe('dispatch: effect chain', () => {
  function setup() {
    const idGen = seededGen(); const initial = blankProject(idGen, 'fx'); const a = root(initial).tracks[0].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const l = (actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 }) as { ok: true; value: string }).value
    return { actor, l }
  }
  const fx = (actor: ReturnType<typeof createActor>, l: string) =>
    root(actor.snapshot()).tracks[0].layers.find((x) => x.id === l)!.effects

  it('add → update(enabled) → move → remove', () => {
    const { actor, l } = setup()
    const e1 = (actor.dispatch('add_effect', { layer: l, kind: 'blur' }) as { ok: true; value: string }).value
    const e2 = (actor.dispatch('add_effect', { layer: l, kind: 'brightness' }) as { ok: true; value: string }).value
    expect(fx(actor, l).map((e) => e.id)).toEqual([e1, e2])
    expect(actor.dispatch('update_effect', { layer: l, effect: e1, patch: { enabled: false } }).ok).toBe(true)
    expect(fx(actor, l)[0].enabled).toBe(false)
    expect(actor.dispatch('move_effect', { layer: l, effect: e2, new_index: 0 }).ok).toBe(true)
    expect(fx(actor, l).map((e) => e.id)).toEqual([e2, e1])
    expect(actor.dispatch('remove_effect', { layer: l, effect: e1 }).ok).toBe(true)
    expect(fx(actor, l).map((e) => e.id)).toEqual([e2])
  })
  // `update_effect` is the only command that can UNSET a param — the
  // `effects[..].params[..]` param-track path lazily creates a slot and never
  // drops one — so the removal has to be undoable like any other edit, and set
  // + unset in one patch has to be ONE undo (that is what reset-parameters is).
  it('update_effect sets and unsets in one commit; undo restores the removed key', () => {
    const { actor, l } = setup()
    const e = (actor.dispatch('add_effect', { layer: l, kind: 'blur' }) as { ok: true; value: string }).value
    const st = (v: number) => ({ mode: 'Static', value: v })
    expect(actor.dispatch('update_effect', { layer: l, effect: e, patch: { params: { strength: st(30), radius: st(4) } } }).ok).toBe(true)
    const before = actor.historyStatus().len

    expect(actor.dispatch('update_effect', { layer: l, effect: e, patch: { params: { strength: st(12), radius: null } } }).ok).toBe(true)
    expect(fx(actor, l)[0].params).toEqual({ strength: st(12) })
    expect(actor.historyStatus().len).toBe(before + 1) // one patch, one entry

    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(fx(actor, l)[0].params).toEqual({ strength: st(30), radius: st(4) })
  })

  it('add_effect on a missing layer fails LayerNotFound but burns the id', () => {
    // The same script with and without the refused add: the seeded idGen makes
    // the burned id visible as the next effect's id shifted forward by one.
    const nextEffectId = (withFailedAdd: boolean): string => {
      const { actor, l } = setup()
      if (withFailedAdd) {
        const r = actor.dispatch('add_effect', { layer: '00000000-0000-0000-0000-000000000000', kind: 'blur' })
        expect(r.ok).toBe(false); expect((r as { ok: false; error: { error: string } }).error.error).toBe('LayerNotFound')
      }
      const eAfter = (actor.dispatch('add_effect', { layer: l, kind: 'blur' }) as { ok: true; value: string }).value
      expect(fx(actor, l).map((e) => e.id)).toEqual([eAfter])
      return eAfter
    }
    const seq = (id: string) => parseInt(id.replace(/-/g, ''), 16)
    expect(seq(nextEffectId(true))).toBe(seq(nextEffectId(false)) + 1)
  })
  it('one move_effect dispatch records exactly one history entry (pointer drop = one undo)', () => {
    const { actor, l } = setup()
    const e1 = (actor.dispatch('add_effect', { layer: l, kind: 'blur' }) as { ok: true; value: string }).value
    actor.dispatch('add_effect', { layer: l, kind: 'brightness' })
    const before = actor.historyStatus().len
    expect(actor.dispatch('move_effect', { layer: l, effect: e1, new_index: 1 }).ok).toBe(true)
    expect(actor.historyStatus().len).toBe(before + 1)
  })
})

describe('dispatch: transitions', () => {
  function setup() {
    const idGen = seededGen(); const initial = blankProject(idGen, 'tr'); const a = root(initial).tracks[0].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const a1 = (actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 0, t_end_us: 2_000_000 }) as { ok: true; value: string }).value
    const a2 = (actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 2_000_000, t_end_us: 4_000_000 }) as { ok: true; value: string }).value
    return { actor, a1, a2 }
  }
  const fromEnd = (actor: ReturnType<typeof createActor>, id: string) =>
    root(actor.snapshot()).tracks[0].layers.find((l) => l.id === id)!.t_end_us

  const toStart = (actor: ReturnType<typeof createActor>, id: string) =>
    root(actor.snapshot()).tracks[0].layers.find((l) => l.id === id)!.t_start_us

  it('add_transition defaults to overlap placement: B moves left, A untouched; remove_transition moves B back', () => {
    const { actor, a1, a2 } = setup()
    const t = actor.dispatch('add_transition', { from: a1, to: a2, duration_us: 1_000_000 })
    expect(t.ok).toBe(true)
    const tid = (t as { ok: true; value: string }).value
    expect(fromEnd(actor, a1)).toBe(2_000_000) // A's trimmed range is sacred
    expect(toStart(actor, a2)).toBe(1_000_000) // B opened the overlap by moving left
    expect(root(actor.snapshot()).transitions.map((x) => x.id)).toEqual([tid])
    expect(root(actor.snapshot()).transitions[0].extended_us).toBe(0)
    expect(actor.dispatch('remove_transition', { transition: tid }).ok).toBe(true)
    expect(toStart(actor, a2)).toBe(2_000_000) // adjacency restored exactly
    expect(fromEnd(actor, a1)).toBe(2_000_000)
    expect(root(actor.snapshot()).transitions).toEqual([])
  })
  it("add_transition placement 'extend' still borrows tail: from_layer extends and remove shrinks it back", () => {
    const { actor, a1, a2 } = setup()
    const t = actor.dispatch('add_transition', { from: a1, to: a2, duration_us: 1_000_000, placement: 'extend' })
    expect(t.ok).toBe(true)
    expect(fromEnd(actor, a1)).toBe(3_000_000)
    expect(toStart(actor, a2)).toBe(2_000_000)
    expect(root(actor.snapshot()).transitions[0].extended_us).toBe(1_000_000)
    expect(actor.dispatch('remove_transition', { transition: (t as { ok: true; value: string }).value }).ok).toBe(true)
    expect(fromEnd(actor, a1)).toBe(2_000_000)
  })
  it('add_transition with cross-track to-layer fails LayerNotFound', () => {
    const { actor, a1 } = setup()
    const far = (actor.dispatch('add_layer', { track: root(actor.snapshot()).tracks[1].id, kind: 'color', t_start_us: 9_000_000, t_end_us: 10_000_000 }) as { ok: true; value: string }).value
    const r = actor.dispatch('add_transition', { from: a1, to: far, duration_us: 1_000_000 })
    expect(r.ok).toBe(false)
    expect((r as { ok: false; error: { error: string } }).error.error).toBe('LayerNotFound') // far is on a different track → not found on a1's track
  })
  it('a cross-track add_transition refusal burns no id', () => {
    // A control actor runs the same script without the refused add: the next
    // minted id must match.
    const nextLayerId = (withFailedAdd: boolean): string => {
      const { actor, a1 } = setup()
      const far = (actor.dispatch('add_layer', { track: root(actor.snapshot()).tracks[1].id, kind: 'color', t_start_us: 9_000_000, t_end_us: 10_000_000 }) as { ok: true; value: string }).value
      if (withFailedAdd) expect(actor.dispatch('add_transition', { from: a1, to: far, duration_us: 1_000_000 }).ok).toBe(false)
      const r = actor.dispatch('add_layer', { track: root(actor.snapshot()).tracks[0].id, kind: 'color', t_start_us: 5_000_000, t_end_us: 6_000_000 })
      expect(r.ok).toBe(true)
      return r.ok ? (r.value as string) : ''
    }
    expect(nextLayerId(true)).toBe(nextLayerId(false))
  })
  it('remove_transition unknown id → TransitionNotFound', () => {
    const { actor } = setup()
    const r = actor.dispatch('remove_transition', { transition: '00000000-0000-0000-0000-000000000000' })
    expect(r.ok).toBe(false); expect((r as { ok: false; error: { error: string } }).error.error).toBe('TransitionNotFound')
  })

  // ── kind + direction parsing ──
  const errOf = (r: ReturnType<ReturnType<typeof createActor>['dispatch']>) =>
    (r as { ok: false; error: { error: string; field?: string } }).error

  it('add_transition without kind defaults to Crossfade (pre-04 behavior)', () => {
    const { actor, a1, a2 } = setup()
    expect(actor.dispatch('add_transition', { from: a1, to: a2, duration_us: 1_000_000 }).ok).toBe(true)
    expect(root(actor.snapshot()).transitions[0].kind).toEqual({ kind: 'Crossfade' })
  })
  it('add_transition parses all three kinds (Wipe/Slide carry direction)', () => {
    for (const [kind, direction, expected] of [
      ['Crossfade', undefined, { kind: 'Crossfade' }],
      ['Wipe', 'left', { kind: 'Wipe', direction: 'left' }],
      ['Slide', 'up', { kind: 'Slide', direction: 'up' }],
    ] as const) {
      const { actor, a1, a2 } = setup()
      const r = actor.dispatch('add_transition', { from: a1, to: a2, duration_us: 1_000_000, kind, direction })
      expect(r.ok, `kind ${kind}`).toBe(true)
      expect(root(actor.snapshot()).transitions[0].kind).toEqual(expected)
    }
  })
  it('add_transition Wipe/Slide without direction → InvalidArgument(direction)', () => {
    for (const kind of ['Wipe', 'Slide']) {
      const { actor, a1, a2 } = setup()
      const r = actor.dispatch('add_transition', { from: a1, to: a2, duration_us: 1_000_000, kind })
      expect(r.ok).toBe(false)
      expect([errOf(r).error, errOf(r).field]).toEqual(['InvalidArgument', 'direction'])
      expect(root(actor.snapshot()).transitions).toEqual([])
    }
  })
  it('add_transition Crossfade WITH direction → InvalidArgument(direction) (strict pairing)', () => {
    const { actor, a1, a2 } = setup()
    const r = actor.dispatch('add_transition', { from: a1, to: a2, duration_us: 1_000_000, kind: 'Crossfade', direction: 'left' })
    expect(r.ok).toBe(false)
    expect([errOf(r).error, errOf(r).field]).toEqual(['InvalidArgument', 'direction'])
  })
  it('add_transition unknown kind / bad direction string → InvalidArgument', () => {
    const { actor, a1, a2 } = setup()
    const badKind = actor.dispatch('add_transition', { from: a1, to: a2, duration_us: 1_000_000, kind: 'Dissolve' })
    expect([errOf(badKind).error, errOf(badKind).field]).toEqual(['InvalidArgument', 'kind'])
    const badDir = actor.dispatch('add_transition', { from: a1, to: a2, duration_us: 1_000_000, kind: 'Wipe', direction: 'sideways' })
    expect([errOf(badDir).error, errOf(badDir).field]).toEqual(['InvalidArgument', 'direction'])
    expect(root(actor.snapshot()).transitions).toEqual([])
  })

  // ── update_transition dispatch ──
  function withCrossfade() {
    const s = setup()
    const tid = (s.actor.dispatch('add_transition', { from: s.a1, to: s.a2, duration_us: 1_000_000 }) as { ok: true; value: string }).value
    return { ...s, tid } // overlap add: a2 moved to [1M,3M], e = 0; window [1M,2M]
  }
  it('update_transition duration patch moves the incoming layer (e = 0, nothing borrowed); ONE recorded entry (one undo)', () => {
    const { actor, a1, a2, tid } = withCrossfade()
    const before = actor.historyStatus().len
    expect(actor.dispatch('update_transition', { transition: tid, duration_us: 500_000 }).ok).toBe(true)
    expect(root(actor.snapshot()).transitions[0].duration_us).toBe(500_000)
    expect(fromEnd(actor, a1)).toBe(2_000_000) // sacred end never moves on an e = 0 shrink
    expect(toStart(actor, a2)).toBe(1_500_000) // the shrink rides the same commit as B's move
    expect(actor.historyStatus().len).toBe(before + 1)
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(root(actor.snapshot()).transitions[0].duration_us).toBe(1_000_000)
    expect(toStart(actor, a2)).toBe(1_000_000)
  })
  it('update_transition kind patch (+direction) swaps kind without touching geometry', () => {
    const { actor, a1, a2, tid } = withCrossfade()
    expect(actor.dispatch('update_transition', { transition: tid, kind: 'Wipe', direction: 'right' }).ok).toBe(true)
    expect(root(actor.snapshot()).transitions[0].kind).toEqual({ kind: 'Wipe', direction: 'right' })
    expect([fromEnd(actor, a1), toStart(actor, a2)]).toEqual([2_000_000, 1_000_000]) // untouched
  })
  it('update_transition duration + kind together in one commit', () => {
    const { actor, a1, a2, tid } = withCrossfade()
    const before = actor.historyStatus().len
    expect(actor.dispatch('update_transition', { transition: tid, duration_us: 1_500_000, kind: 'Slide', direction: 'down' }).ok).toBe(true)
    expect(root(actor.snapshot()).transitions[0]).toMatchObject({ duration_us: 1_500_000, kind: { kind: 'Slide', direction: 'down' } })
    // Growth never borrows (ADR 0048): the outgoing tail stays put and the incoming
    // layer opens the extra overlap by moving left.
    expect(fromEnd(actor, a1)).toBe(2_000_000)
    expect(root(actor.snapshot()).tracks[0].layers.find((l) => l.id === a2)!.t_start_us).toBe(500_000)
    expect(actor.historyStatus().len).toBe(before + 1)
  })
  it('update_transition direction without kind → InvalidArgument(direction)', () => {
    const { actor, tid } = withCrossfade()
    const r = actor.dispatch('update_transition', { transition: tid, direction: 'left' })
    expect([errOf(r).error, errOf(r).field]).toEqual(['InvalidArgument', 'direction'])
  })
  it('update_transition unknown id → TransitionNotFound', () => {
    const { actor } = withCrossfade()
    const r = actor.dispatch('update_transition', { transition: '00000000-0000-0000-0000-000000000000', duration_us: 500_000 })
    expect([errOf(r).error]).toEqual(['TransitionNotFound'])
  })
})

describe('dispatch: set_composition full', () => {
  function withTwoLayers() {
    const idGen = seededGen(); const initial = blankProject(idGen, 'sc')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    actor.dispatch('add_layer', { track: root(initial).tracks[0].id, kind: 'color', t_start_us: 0, t_end_us: 2_000_000 })
    actor.dispatch('add_layer', { track: root(initial).tracks[1].id, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    return actor
  }
  // ── The rate lock (spec R2-D1/R2-D2) ─────────────────────────────────────────
  it('fps is locked once any track holds a layer', () => {
    const actor = withTwoLayers()
    const before = JSON.stringify(actor.snapshot())
    const historyBefore = actor.historyStatus().len
    const events: string[] = []
    actor.subscribe((e) => events.push(e.summary))

    const r = actor.dispatch('set_composition', { fps: { num: 24, den: 1 } })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      // Structured, self-correcting: the caller learns the rate it is stuck with,
      // what it asked for, and WHY — without a second round trip.
      expect(r.error).toEqual({
        error: 'FpsLockedByContent',
        current: { num: 30, den: 1 },
        requested: { num: 24, den: 1 },
        layer_count: 2,
        locked_by: 'current',
      })
    }
    // Mints no op_id, records nothing, emits nothing, changes nothing.
    expect(JSON.stringify(actor.snapshot())).toBe(before)
    expect(actor.historyStatus().len).toBe(historyBefore)
    expect(events).toEqual([])
  })

  // ── The lock's history scope ─────────────────────────────────────────────────
  // The whole point: an unrecorded rate change lands in EVERY snapshot, so judging
  // the lock on the current state alone would leave undo as a backdoor that hands
  // back old-grid layers at the new rate.
  it('fps stays locked after the layers are deleted — undo could still resurrect them', () => {
    const actor = withTwoLayers()
    for (const t of root(actor.snapshot()).tracks) {
      for (const l of t.layers) expect(actor.dispatch('delete_layers', { layers: [l.id] }).ok).toBe(true)
    }
    expect(root(actor.snapshot()).tracks.every((t) => t.layers.length === 0)).toBe(true)

    const r = actor.dispatch('set_composition', { fps: { num: 24, den: 1 } })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      // layer_count is the LIVE count and is honestly 0; locked_by is what carries
      // the real reason, so a caller must not read 0 as "nothing is blocking".
      expect(r.error).toEqual({
        error: 'FpsLockedByContent',
        current: { num: 30, den: 1 },
        requested: { num: 24, den: 1 },
        layer_count: 0,
        locked_by: 'history',
      })
    }
    // And the undo path it protects still returns the layers at the ORIGINAL rate.
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(root(actor.snapshot()).fps).toEqual({ num: 30, den: 1 })
  })

  it('a checkpoint holding a layer locks the rate even with an empty stack head', () => {
    const idGen = seededGen(); const initial = blankProject(idGen, 'sc-cp')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const layer = actor.dispatch('add_layer', { track: root(initial).tracks[0].id, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    expect(layer.ok).toBe(true)
    actor.checkpoint('before the purge')
    expect(actor.dispatch('delete_layers', { layers: [layer.ok ? layer.value : ''] }).ok).toBe(true)

    const r = actor.dispatch('set_composition', { fps: { num: 24, den: 1 } })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatchObject({ error: 'FpsLockedByContent', locked_by: 'history' })
  })

  it('a project that has never held a layer is freely re-rateable', () => {
    const idGen = seededGen(); const initial = blankProject(idGen, 'sc-virgin')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    // Markers and a pinned duration are stored history too, but neither locks (R2-D2).
    expect(actor.dispatch('add_marker', { t_us: 100_000, end_t_us: 400_000, label: 'm' }).ok).toBe(true)
    expect(actor.dispatch('set_composition', { duration_us: 5_000_000 }).ok).toBe(true)
    expect(actor.dispatch('set_composition', { fps: { num: 24, den: 1 } }).ok).toBe(true)
    expect(root(actor.snapshot()).fps).toEqual({ num: 24, den: 1 })
  })

  it('a locked fps patch consumes no op_id', () => {
    // The seeded idGen makes this directly observable: run the same script with and
    // without the rejected patch in the middle. If the failure had reached commit()
    // — or minted an id anywhere else — the ids would diverge from here on.
    const nextLayerId = (withFailedPatch: boolean): string => {
      const actor = withTwoLayers()
      if (withFailedPatch) {
        expect(actor.dispatch('set_composition', { fps: { num: 24, den: 1 } }).ok).toBe(false)
      }
      const r = actor.dispatch('add_layer', { track: root(actor.snapshot()).tracks[0].id, kind: 'color', t_start_us: 2_000_000, t_end_us: 3_000_000 })
      expect(r.ok).toBe(true)
      return r.ok ? (r.value as string) : ''
    }
    expect(nextLayerId(true)).toBe(nextLayerId(false))
  })

  it('fps change on a LAYER-LESS project re-snaps markers + duration in EVERY snapshot, unrecorded', () => {
    const idGen = seededGen(); const initial = blankProject(idGen, 'sc-empty')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    // Markers and a pinned duration do NOT lock the rate (R2-D2) — and both must
    // land canonical on the new grid or the grid backstop rejects the whole change.
    // TWO recorded marker adds, so the stack holds an intermediate snapshot with a
    // marker in it — that older snapshot is what the per-snapshot re-snap is for.
    expect(actor.dispatch('add_marker', { t_us: 100_000, end_t_us: 400_000, label: 'm1' }).ok).toBe(true)
    expect(actor.dispatch('add_marker', { t_us: 700_000, label: 'm2' }).ok).toBe(true)
    expect(actor.dispatch('set_composition', { duration_us: 5_000_000 }).ok).toBe(true)
    const historyBefore = actor.historyStatus().len

    expect(actor.dispatch('set_composition', { fps: { num: 30_000, den: 1001 } }).ok).toBe(true)
    const after = actor.snapshot()
    expect(root(after).fps).toEqual({ num: 30_000, den: 1001 })
    expect(root(after).duration_pinned).toBe(true)
    // 5_000_000 µs at 29.97 → frame 149.85 → 150 → 150 * 1e6 * 1001 / 30000.
    expect(root(after).duration_us).toBe(5_005_000)
    expect(root(after).markers[0].t_us).toBe(100_100) // frame 3
    expect(root(after).markers[0].end_t_us).toBe(400_400) // frame 12
    expect(actor.historyStatus().len).toBe(historyBefore) // unrecorded — no new entry

    // Undo back over the second marker add. The rate persists (patched into that
    // snapshot too) and — the reason the re-snap must be per-snapshot — the marker
    // it restores is canonical on the NEW grid, not the rate it was authored at.
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    const older = actor.snapshot()
    expect(root(older).markers).toHaveLength(1)
    expect(root(older).fps).toEqual({ num: 30_000, den: 1001 })
    expect(root(older).markers[0].t_us).toBe(100_100)
    expect(root(older).markers[0].end_t_us).toBe(400_400)
    expect(actor.dispatch('undo', {}).ok).toBe(true) // back to Initial
    expect(root(actor.snapshot()).fps).toEqual({ num: 30_000, den: 1001 })
    expect(root(actor.snapshot()).markers).toEqual([])
  })

  it('a pinned duration is unrecorded and floored per snapshot at that snapshot\'s own content end', () => {
    // Snapshot A holds a 10 s layer; the head trims it to 2 s. Pinning 3 s must NOT
    // copy 3 s into A — that would leave A's own layer stranded 7 s past the end.
    const idGen = seededGen(); const initial = blankProject(idGen, 'sc-guard')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const added = actor.dispatch('add_layer', { track: root(initial).tracks[0].id, kind: 'color', t_start_us: 0, t_end_us: 10_000_000 })
    expect(added.ok).toBe(true)
    const layerId = added.ok ? (added.value as string) : ''
    expect(actor.dispatch('trim_layer', { layer: layerId, edge: 'out', new_t_us: 2_000_000 }).ok).toBe(true)
    const historyBefore = actor.historyStatus().len

    expect(actor.dispatch('set_composition', { duration_us: 3_000_000 }).ok).toBe(true)
    expect(root(actor.snapshot()).duration_us).toBe(3_000_000)
    expect(root(actor.snapshot()).duration_pinned).toBe(true)
    expect(actor.historyStatus().len).toBe(historyBefore) // unrecorded

    // Undo back to the 10 s-layer snapshot: pin survives (unrecorded), but the value
    // is that snapshot's own content end, so nothing is stranded.
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    const back = actor.snapshot()
    expect(root(back).tracks[0].layers[0].t_end_us).toBe(10_000_000)
    expect(root(back).duration_pinned).toBe(true)
    expect(root(back).duration_us).toBe(10_000_000)
    // The invariant this all exists to protect, asserted directly.
    const maxEnd = Math.max(...root(back).tracks.flatMap((t) => t.layers.map((l) => l.t_end_us)))
    expect(root(back).duration_us).toBeGreaterThanOrEqual(maxEnd)
  })

  it('fit_composition_to_layers is unrecorded and refits each snapshot to its own high-water mark', () => {
    const idGen = seededGen(); const initial = blankProject(idGen, 'sc-fit')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const added = actor.dispatch('add_layer', { track: root(initial).tracks[0].id, kind: 'color', t_start_us: 0, t_end_us: 4_000_000 })
    const layerId = added.ok ? (added.value as string) : ''
    expect(actor.dispatch('trim_layer', { layer: layerId, edge: 'out', new_t_us: 1_000_000 }).ok).toBe(true)
    expect(actor.dispatch('set_composition', { duration_us: 9_000_000 }).ok).toBe(true)
    const historyBefore = actor.historyStatus().len

    expect(actor.dispatch('fit_composition_to_layers', {}).ok).toBe(true)
    expect(root(actor.snapshot()).duration_pinned).toBe(false)
    expect(root(actor.snapshot()).duration_us).toBe(1_000_000) // head's own content end
    expect(actor.historyStatus().len).toBe(historyBefore) // unrecorded

    expect(actor.dispatch('undo', {}).ok).toBe(true) // the 4 s-layer snapshot
    expect(root(actor.snapshot()).duration_pinned).toBe(false) // unpin survived
    expect(root(actor.snapshot()).duration_us).toBe(4_000_000) // ITS own mark, not 1 s
  })
  it('canvas-only change is unrecorded and survives undo of a prior edit', () => {
    const idGen = seededGen(); const initial = blankProject(idGen, 'sc2')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    actor.dispatch('add_layer', { track: root(initial).tracks[0].id, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    expect(actor.dispatch('set_composition', { width: 1280, height: 720 }).ok).toBe(true)
    expect(root(actor.snapshot()).width).toBe(1280)
    actor.dispatch('undo', {}) // back to Initial — canvas must persist (replace-everywhere)
    expect(root(actor.snapshot()).width).toBe(1280)
    expect(root(actor.snapshot()).tracks[0].layers).toHaveLength(0)
  })
  it('pins duration on explicit duration write', () => {
    const actor = withTwoLayers()
    expect(actor.dispatch('set_composition', { duration_us: 10_000_000 }).ok).toBe(true)
    expect(root(actor.snapshot()).duration_us).toBe(10_000_000)
    expect(root(actor.snapshot()).duration_pinned).toBe(true)
  })
  it('floors a duration pinned below the content end at that end', () => {
    const actor = withTwoLayers()
    const contentEnd = Math.max(...root(actor.snapshot()).tracks.flatMap((t) => t.layers.map((l) => l.t_end_us)))
    expect(actor.dispatch('set_composition', { duration_us: contentEnd / 2 }).ok).toBe(true)
    expect(root(actor.snapshot()).duration_us).toBe(contentEnd)
    expect(root(actor.snapshot()).duration_pinned).toBe(true)
  })
  it('valid mixed canvas + duration', () => {
    const actor = withTwoLayers()
    const r = actor.dispatch('set_composition', { width: 1280, height: 720, duration_us: 5_000_000 })
    expect(r.ok).toBe(true)
    expect(root(actor.snapshot()).width).toBe(1280)
    expect(root(actor.snapshot()).height).toBe(720)
    expect(root(actor.snapshot()).duration_us).toBe(5_000_000)
    expect(root(actor.snapshot()).duration_pinned).toBe(true)
  })
  it('atomicity rollback: invalid canvas blocks duration from being applied', () => {
    const actor = withTwoLayers()
    const preDuration = root(actor.snapshot()).duration_us
    const r = actor.dispatch('set_composition', { width: 0, duration_us: 5_000_000 })
    expect(r.ok).toBe(false)
    expect((r as { ok: false; error: { error: string } }).error.error).toBe('ValidationFailed')
    expect(root(actor.snapshot()).width).toBe(1920)
    expect(root(actor.snapshot()).duration_us).toBe(preDuration)
    expect(root(actor.snapshot()).duration_pinned).toBe(false)
  })
  it('fps + duration combined pins duration at the frame-snapped value', () => {
    // Layer-less, because the rate lock refuses the whole patch once a layer
    // exists (tested below).
    const idGen = seededGen(); const initial = blankProject(idGen, 'sc-fps-dur')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    // 3.02 s is frame 72.48 at 24 fps, so it lands on frame 72. Snapped on the
    // old 30 fps grid first it would land on frame 73 instead.
    const r = actor.dispatch('set_composition', { fps: { num: 24, den: 1 }, duration_us: 3_020_000 })
    expect(r.ok).toBe(true)
    expect(root(actor.snapshot()).fps).toEqual({ num: 24, den: 1 })
    expect(root(actor.snapshot()).duration_pinned).toBe(true)
    expect(root(actor.snapshot()).duration_us).toBe(72 * 1_000_000 / 24)
  })

  it('the lock rejects the whole patch — a bundled duration/canvas write does not slip through', () => {
    const actor = withTwoLayers()
    const before = root(actor.snapshot())
    const r = actor.dispatch('set_composition', { fps: { num: 24, den: 1 }, duration_us: 9_000_000, width: 1280 })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.error).toBe('FpsLockedByContent')
    expect(root(actor.snapshot()).duration_us).toBe(before.duration_us)
    expect(root(actor.snapshot()).duration_pinned).toBe(before.duration_pinned)
    expect(root(actor.snapshot()).width).toBe(before.width)
  })
})

describe('dispatch: media pool + media layers', () => {
  const VID = '00000000-0000-0000-0000-0000000000aa'
  function setup() {
    const idGen = seededGen(); const initial = blankProject(idGen, 'm'); const a = root(initial).tracks[0].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    return { actor, a }
  }
  it('add_media inserts into the pool (unrecorded) and survives undo of a later edit', () => {
    const { actor, a } = setup()
    expect(actor.dispatch('add_media', { id: VID, kind: 'Video', duration_us: 4_000_000 }).ok).toBe(true)
    expect(Object.keys(actor.snapshot().media_pool)).toEqual([VID])
    actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 }) // recorded
    actor.dispatch('undo', {})
    expect(root(actor.snapshot()).tracks[0].layers).toHaveLength(0) // edit undone
    expect(Object.keys(actor.snapshot().media_pool)).toEqual([VID]) // pool persists (replace-everywhere)
  })
  it('add_layer video referencing pooled media succeeds', () => {
    const { actor, a } = setup()
    actor.dispatch('add_media', { id: VID, kind: 'Video', duration_us: 4_000_000 })
    const r = actor.dispatch('add_layer', { track: a, kind: 'video', media: VID, src_in_us: 0, src_out_us: 4_000_000, t_start_us: 0, t_end_us: 4_000_000 })
    expect(r.ok).toBe(true)
    expect(root(actor.snapshot()).tracks[0].layers[0].params.kind).toBe('VideoClip')
  })
  it('add_layer video with media NOT in the pool → ValidationFailed(MissingMedia)', () => {
    const { actor, a } = setup()
    const r = actor.dispatch('add_layer', { track: a, kind: 'video', media: VID, src_in_us: 0, src_out_us: 4_000_000, t_start_us: 0, t_end_us: 4_000_000 })
    expect(r.ok).toBe(false)
    const err = (r as { ok: false; error: { error: string; detail?: { rule: string } } }).error
    expect([err.error, err.detail?.rule]).toEqual(['ValidationFailed', 'MissingMedia'])
  })
  it('add_layer video whose src_out exceeds the media duration → SrcRangeExceedsMedia', () => {
    const { actor, a } = setup()
    actor.dispatch('add_media', { id: VID, kind: 'Video', duration_us: 2_000_000 })
    const r = actor.dispatch('add_layer', { track: a, kind: 'video', media: VID, src_in_us: 0, src_out_us: 5_000_000, t_start_us: 0, t_end_us: 5_000_000 })
    expect((r as { ok: false; error: { detail?: { rule: string } } }).error.detail?.rule).toBe('SrcRangeExceedsMedia')
  })
})

describe('dispatch: separate_audio', () => {
  const AID = '00000000-0000-0000-0000-0000000000bb'
  it('separate_audio lifts the audio layer onto a new track', () => {
    const idGen = seededGen(); const initial = blankProject(idGen, 'sa'); const a = root(initial).tracks[0].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    actor.dispatch('add_media', { id: AID, kind: 'Audio', duration_us: 3_000_000 })
    const l = (actor.dispatch('add_layer', { track: a, kind: 'audio', media: AID, src_in_us: 0, src_out_us: 3_000_000, t_start_us: 0, t_end_us: 3_000_000 }) as { ok: true; value: string }).value
    const r = actor.dispatch('separate_audio', { layer: l })
    expect(r.ok).toBe(true)
    const tracks = root(actor.snapshot()).tracks
    expect(tracks[0].id).toBe((r as { ok: true; value: string }).value) // new track inserted before A
    expect(tracks[0].layers.map((x) => x.id)).toEqual([l])
    // A-roll carries no stored label of its own, so there is no source name to
    // quote — the lifted lane derives one (mutations/media.test.ts covers both
    // halves of the exception).
    expect(tracks[0].label).toBeNull()
  })
  // Lifting is a layer leaving a lane, so the one cleanup rule reaches here too.
  // Unreachable in the usual A/V-pair case (the video keeps the lane occupied) and
  // never on A-roll above, which carries a role — so the lone-audio-on-a-spawned-
  // lane case is the only one that can observe it.
  it('separate_audio prunes the lane it emptied, and one undo restores both', () => {
    const idGen = seededGen(); const initial = blankProject(idGen, 'sa3')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    actor.dispatch('add_media', { id: AID, kind: 'Audio', duration_us: 3_000_000 })
    const extra = (actor.dispatch('add_track', {}) as { ok: true; value: string }).value
    const l = (actor.dispatch('add_layer', { track: extra, kind: 'audio', media: AID, src_in_us: 0, src_out_us: 3_000_000, t_start_us: 0, t_end_us: 3_000_000 }) as { ok: true; value: string }).value
    expect(root(actor.snapshot()).tracks).toHaveLength(3)

    const lifted = (actor.dispatch('separate_audio', { layer: l }) as { ok: true; value: string }).value
    const after = root(actor.snapshot()).tracks
    expect(after.map((t) => t.id)).not.toContain(extra) // emptied by the lift
    expect(after).toHaveLength(3) // the lifted lane took the pruned one's slot
    expect(after.find((t) => t.id === lifted)!.layers.map((x) => x.id)).toEqual([l])

    expect(actor.dispatch('undo', {}).ok).toBe(true)
    const undone = root(actor.snapshot()).tracks
    expect(undone.map((t) => t.id)).toContain(extra)
    expect(undone.find((t) => t.id === extra)!.layers.map((x) => x.id)).toEqual([l])
    expect(undone.map((t) => t.id)).not.toContain(lifted)
  })
  it('separate_audio on a color layer → WrongLayerKind', () => {
    const idGen = seededGen(); const initial = blankProject(idGen, 'sa2'); const a = root(initial).tracks[0].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const l = (actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 }) as { ok: true; value: string }).value
    const r = actor.dispatch('separate_audio', { layer: l })
    expect((r as { ok: false; error: { error: string } }).error.error).toBe('WrongLayerKind')
  })
  it('separate_audio on a missing layer → LayerNotFound', () => {
    const idGen = seededGen(); const initial = blankProject(idGen, 'sa3')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const r = actor.dispatch('separate_audio', { layer: '00000000-0000-0000-0000-000000000000' })
    expect((r as { ok: false; error: { error: string } }).error.error).toBe('LayerNotFound')
  })
})

describe('dispatch: params', () => {
  function textActor() {
    const idGen = seededGen(); const initial = blankProject(idGen, 'pp')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const id = (actor.dispatch('add_layer', { track: root(initial).tracks[1].id, kind: 'text', t_start_us: 0, t_end_us: 2_000_000 }) as { ok: true; value: string }).value
    return { actor, id }
  }
  it('update_layer_params merges fields (recorded; undoable)', () => {
    const { actor, id } = textActor()
    const before = JSON.stringify(actor.snapshot())
    expect(actor.dispatch('update_layer_params', { layer: id, patch: { kind: 'Text', opacity: 0.25, content: 'z' } }).ok).toBe(true)
    const t = root(actor.snapshot()).tracks[1].layers[0].params as Extract<import('./model').LayerParams, { kind: 'Text' }>
    expect([t.opacity, t.content]).toEqual([{ mode: 'Static', value: 0.25 }, 'z'])
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(JSON.stringify(actor.snapshot())).toBe(before)
  })
  it('update_layer_params kind mismatch → LayerParamsKindMismatch', () => {
    const { actor, id } = textActor()
    const r = actor.dispatch('update_layer_params', { layer: id, patch: { kind: 'Color', width: 1 } })
    expect((r as { ok: false; error: { error: string } }).error.error).toBe('LayerParamsKindMismatch')
  })
  it('update_layer_param_track writes opacity keyframes', () => {
    const { actor, id } = textActor()
    const track = { mode: 'Keyframed', extrapolate: { before: 'Hold', after: 'Hold' }, value: [
      { id: '00000000-0000-0000-0000-0000000000f1', t_us: 0, value: 0, in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' } },
      { id: '00000000-0000-0000-0000-0000000000f2', t_us: 1_000_000, value: 1, in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' } }] }
    expect(actor.dispatch('update_layer_param_track', { layer: id, param_key: 'opacity', track }).ok).toBe(true)
    expect((root(actor.snapshot()).tracks[1].layers[0].params as { opacity: { mode: string } }).opacity.mode).toBe('Keyframed')
  })
  it('update_layer_param_tracks applies a batch in one commit (one undo reverts all)', () => {
    const { actor, id } = textActor()
    const before = JSON.stringify(actor.snapshot())
    const kf = (v: number) => ({ mode: 'Keyframed', extrapolate: { before: 'Hold', after: 'Hold' }, value: [{ id: '00000000-0000-0000-0000-0000000000f1', t_us: 0, value: v, in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' } }, { id: '00000000-0000-0000-0000-0000000000f2', t_us: 1_000_000, value: v, in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' } }] })
    expect(actor.dispatch('update_layer_param_tracks', { layer: id, entries: [['x', kf(0)], ['opacity', kf(1)]] }).ok).toBe(true)
    expect(actor.dispatch('undo', {}).ok).toBe(true) // single commit → one undo
    expect(JSON.stringify(actor.snapshot())).toBe(before)
  })

  // ── update_param_tracks_multi — the cross-layer batch ──────────────────────
  // The keyframe marquee's op: a swept selection spans layers, and the whole
  // contract is that N layers still cost ONE history entry.
  const kfTrack = (v: number) => ({ mode: 'Keyframed', extrapolate: { before: 'Hold', after: 'Hold' }, value: [
    { id: '00000000-0000-0000-0000-0000000000f1', t_us: 0, value: v, in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' } },
    { id: '00000000-0000-0000-0000-0000000000f2', t_us: 1_000_000, value: v, in: { x: 2 / 3, y: 2 / 3, mode: 'Free' }, out: { x: 1 / 3, y: 1 / 3, mode: 'Free' }, continuity: 'Broken', segment: { kind: 'Linear' } }] })
  /** A second text layer on the same lane, clear of the first one's span. */
  function secondTextLayer(actor: ReturnType<typeof textActor>['actor']): string {
    return (actor.dispatch('add_layer', { track: root(actor.snapshot()).tracks[1].id, kind: 'text', t_start_us: 3_000_000, t_end_us: 5_000_000 }) as { ok: true; value: string }).value
  }
  const transformOfLayer = (actor: ReturnType<typeof textActor>['actor'], layerId: string) =>
    root(actor.snapshot()).tracks.flatMap((t) => t.layers).find((l) => l.id === layerId)!.params as {
      transform: { position: { mode: 'XY'; x: { mode: string }; y: { mode: string } }; scale_x: unknown; scale_y: unknown; scale_linked: boolean }
      opacity: { mode: string }
    }

  it('update_param_tracks_multi applies a two-layer, three-param batch that one undo reverts', () => {
    const { actor, id } = textActor()
    const other = secondTextLayer(actor)
    const before = JSON.stringify(actor.snapshot())
    const lenBefore = actor.historyStatus().len
    expect(actor.dispatch('update_param_tracks_multi', { entries: [
      [id, 'x', kfTrack(10)], [id, 'opacity', kfTrack(1)], [other, 'y', kfTrack(20)],
    ] }).ok).toBe(true)
    const first = transformOfLayer(actor, id)
    expect([first.transform.position.x.mode, first.opacity.mode]).toEqual(['Keyframed', 'Keyframed'])
    expect(transformOfLayer(actor, other).transform.position.y.mode).toBe('Keyframed')
    expect(actor.historyStatus().len - lenBefore).toBe(1) // three writes, two layers, ONE entry
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(JSON.stringify(actor.snapshot())).toBe(before)
  })

  it('update_param_tracks_multi runs the scale-link invariant once per layer, after the whole batch', () => {
    const { actor, id } = textActor()
    const other = secondTextLayer(actor)
    expect(actor.dispatch('update_param_tracks_multi', { entries: [
      [id, 'scale_x', kfTrack(2)], [id, 'scale_y', kfTrack(2)], [other, 'scale_x', kfTrack(2)],
    ] }).ok).toBe(true)
    const linked = transformOfLayer(actor, id).transform
    // The fan-out's twin followed AND the pair still reads as linked — a check
    // inside the entry loop would have cleared the flag on the scale_x entry,
    // before scale_y arrived to restore the twinning.
    expect(linked.scale_y).toEqual(linked.scale_x)
    expect(linked.scale_linked).toBe(true)
    // The sweep reaches every distinct layer, not just the first: this one's
    // lone axis genuinely diverged, so its flag is cleared in the same commit.
    expect(transformOfLayer(actor, other).transform.scale_linked).toBe(false)
  })

  it('update_param_tracks_multi with no entries records nothing', () => {
    const { actor } = textActor()
    const before = JSON.stringify(actor.snapshot())
    const lenBefore = actor.historyStatus().len
    expect(actor.dispatch('update_param_tracks_multi', { entries: [] }).ok).toBe(true)
    expect(JSON.stringify(actor.snapshot())).toBe(before)
    expect(actor.historyStatus().len).toBe(lenBefore) // commit's no-op guard: no entry, no op_id
  })
})

describe('dispatch: role gain + flags + project settings', () => {
  function setup() {
    const idGen = seededGen(); const initial = blankProject(idGen, 'r'); const a = root(initial).tracks[0].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    return { actor, a }
  }
  it('set_role_gain inserts a role bus and is undoable (recorded)', () => {
    const { actor } = setup()
    expect(actor.dispatch('set_role_gain', { role: 'music', gain_db: 6 }).ok).toBe(true)
    expect(actor.snapshot().audio_roles.music).toEqual({ gain_db: 6, muted: false, solo: false })
    actor.dispatch('undo', {})
    expect(actor.snapshot().audio_roles).toEqual({}) // recorded → undo clears the bus
  })
  it('reset (set_role_gain to 0) restores neutral gain and is undoable back to the prior gain', () => {
    const { actor } = setup()
    actor.dispatch('set_role_gain', { role: 'music', gain_db: 6 })
    expect(actor.dispatch('set_role_gain', { role: 'music', gain_db: 0 }).ok).toBe(true) // reset = 0 dB
    expect(actor.snapshot().audio_roles.music).toEqual({ gain_db: 0, muted: false, solo: false })
    actor.dispatch('undo', {})
    expect(actor.snapshot().audio_roles.music).toEqual({ gain_db: 6, muted: false, solo: false }) // recorded → undo restores
  })
  it('set_role_gain then update_role_flags: flags preserve the gain', () => {
    const { actor } = setup()
    actor.dispatch('set_role_gain', { role: 'music', gain_db: 6 })
    actor.dispatch('update_role_flags', { role: 'music', patch: { muted: true } })
    expect(actor.snapshot().audio_roles.music).toEqual({ gain_db: 6, muted: true, solo: false })
  })
  it('update_role_flags toggles mute (unrecorded) and survives undo of a later edit', () => {
    const { actor, a } = setup()
    actor.dispatch('update_role_flags', { role: 'dialogue', patch: { muted: true } })
    expect(actor.snapshot().audio_roles.dialogue).toEqual({ gain_db: 0, muted: true, solo: false })
    actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    actor.dispatch('undo', {})
    expect(root(actor.snapshot()).tracks[0].layers).toHaveLength(0) // edit undone
    expect(actor.snapshot().audio_roles.dialogue).toEqual({ gain_db: 0, muted: true, solo: false }) // flag persists
  })
  it('update_role_flags toggles solo (unrecorded) and survives undo of a later edit', () => {
    const { actor, a } = setup()
    actor.dispatch('update_role_flags', { role: 'music', patch: { solo: true } })
    expect(actor.snapshot().audio_roles.music).toEqual({ gain_db: 0, muted: false, solo: true })
    actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    actor.dispatch('undo', {})
    expect(root(actor.snapshot()).tracks[0].layers).toHaveLength(0) // edit undone
    expect(actor.snapshot().audio_roles.music).toEqual({ gain_db: 0, muted: false, solo: true }) // flag persists
  })
  it('update_project_settings sets prefer_proxies + proxy_overrides (unrecorded, survives undo)', () => {
    const { actor, a } = setup()
    // The override names a POOL item: an id the pool does not hold is refused
    // (MediaNotFound), since the key would resolve to nothing on read-back.
    const m1 = '00000000-0000-0000-0000-0000000000a1'
    actor.dispatch('add_media', { id: m1, kind: 'Video', duration_us: 4_000_000 })
    actor.dispatch('update_project_settings', { patch: { prefer_proxies: true } })
    actor.dispatch('update_project_settings', { patch: { proxy_override: { media_id: m1, value: false } } })
    expect(actor.snapshot().settings.prefer_proxies).toBe(true)
    expect(actor.snapshot().settings.proxy_overrides).toEqual({ [m1]: false })
    const unknown = actor.dispatch('update_project_settings', { patch: { proxy_override: { media_id: '00000000-0000-7000-8000-00000000dead', value: true } } })
    expect(!unknown.ok && unknown.error.error).toBe('MediaNotFound')
    // clearing an override removes the key (Auto = follow global)
    actor.dispatch('update_project_settings', { patch: { proxy_override: { media_id: m1, value: null } } })
    expect(actor.snapshot().settings.proxy_overrides).toEqual({})
    // preference survives undo
    actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    actor.dispatch('undo', {})
    expect(actor.snapshot().settings.prefer_proxies).toBe(true)
  })
  it('update_project_settings stores shot_review, clears it with null, and records nothing', () => {
    const { actor } = setup()
    const before = actor.historyStatus().len
    // The review parameters are a preference, so tuning a threshold must not
    // put an entry between the edit before it and the edit after.
    expect(actor.dispatch('update_project_settings', { patch: { shot_review: { sensitivity: 0.62, min_shot_us: 250_000 } } }).ok).toBe(true)
    expect(actor.snapshot().settings.shot_review).toEqual({ sensitivity: 0.62, min_shot_us: 250_000 })
    expect(actor.historyStatus().len).toBe(before)
    // Untouched by a patch that does not mention it.
    actor.dispatch('update_project_settings', { patch: { prefer_proxies: true } })
    expect(actor.snapshot().settings.shot_review).toEqual({ sensitivity: 0.62, min_shot_us: 250_000 })
    // null = back to the detector's own defaults, which is why no threshold
    // literal lives on this side at all.
    expect(actor.dispatch('update_project_settings', { patch: { shot_review: null } }).ok).toBe(true)
    expect(actor.snapshot().settings.shot_review).toBeNull()
  })
  it('update_project_settings refuses a shot_review outside the reduce bounds, whole', () => {
    const { actor, a } = setup()
    actor.dispatch('update_project_settings', { patch: { shot_review: { sensitivity: 0.5, min_shot_us: 500_000 } } })
    const good = { sensitivity: 0.5, min_shot_us: 500_000 }
    // The same bounds `reduce_shot_report` enforces at the napi boundary: a
    // threshold in [0, 1] and a positive whole number of microseconds.
    for (const bad of [
      { sensitivity: 1.5, min_shot_us: 500_000 },
      { sensitivity: -0.1, min_shot_us: 500_000 },
      { sensitivity: Number.NaN, min_shot_us: 500_000 },
      { sensitivity: 0.5, min_shot_us: 0 },
      { sensitivity: 0.5, min_shot_us: -1 },
      { sensitivity: 0.5, min_shot_us: 1.5 },
    ]) {
      const r = actor.dispatch('update_project_settings', { patch: { shot_review: bad } })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error.error).toBe('InvalidArgument')
      // Refused BEFORE the replace, so the last good pair still stands.
      expect(actor.snapshot().settings.shot_review).toEqual(good)
    }
    // And the preference survives undo like every other unrecorded setting.
    actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    actor.dispatch('undo', {})
    expect(actor.snapshot().settings.shot_review).toEqual(good)
  })
  it('update_project_settings stores pause_review, clears it with null, and records nothing', () => {
    const { actor } = setup()
    const before = actor.historyStatus().len
    const tuned = { threshold_amp: 0.02, min_pause_us: 500_000, pad_us: 100_000 }
    // One recording session is one project, so tuning a threshold is a
    // preference — it must not put an entry between the edit before it and the
    // edit after.
    expect(actor.dispatch('update_project_settings', { patch: { pause_review: tuned } }).ok).toBe(true)
    expect(actor.snapshot().settings.pause_review).toEqual(tuned)
    expect(actor.historyStatus().len).toBe(before)
    // Untouched by a patch that does not mention it, and untouched by the other
    // review preference either.
    actor.dispatch('update_project_settings', { patch: { shot_review: { sensitivity: 0.5, min_shot_us: 500_000 } } })
    expect(actor.snapshot().settings.pause_review).toEqual(tuned)
    // null = back to the detector's own defaults and the pad default.
    expect(actor.dispatch('update_project_settings', { patch: { pause_review: null } }).ok).toBe(true)
    expect(actor.snapshot().settings.pause_review).toBeNull()
  })
  it('update_project_settings refuses a pause_review the pipeline could not honour, whole', () => {
    const { actor, a } = setup()
    const good = { threshold_amp: 0.02, min_pause_us: 500_000, pad_us: 100_000 }
    actor.dispatch('update_project_settings', { patch: { pause_review: good } })
    for (const [bad, field] of [
      [{ ...good, threshold_amp: 1.5 }, 'pause_review.threshold_amp'],
      [{ ...good, threshold_amp: -0.1 }, 'pause_review.threshold_amp'],
      [{ ...good, threshold_amp: Number.NaN }, 'pause_review.threshold_amp'],
      [{ ...good, min_pause_us: 0 }, 'pause_review.min_pause_us'],
      [{ ...good, min_pause_us: 1.5 }, 'pause_review.min_pause_us'],
      [{ ...good, pad_us: -1 }, 'pause_review.pad_us'],
      [{ ...good, pad_us: 1.5 }, 'pause_review.pad_us'],
      // The pair constraint: 2 × 250 ms is not less than a 500 ms minimum, so
      // every pause would come out with no core left to cut.
      [{ ...good, pad_us: 250_000 }, 'pause_review.pad_us'],
    ] as const) {
      const r = actor.dispatch('update_project_settings', { patch: { pause_review: bad } })
      expect(r.ok, field).toBe(false)
      if (!r.ok) {
        expect(r.error.error).toBe('InvalidArgument')
        expect((r.error as { field?: string }).field).toBe(field)
      }
      // Refused BEFORE the replace, so the last good triple still stands.
      expect(actor.snapshot().settings.pause_review).toEqual(good)
    }
    // And the preference survives undo like every other unrecorded setting.
    actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    actor.dispatch('undo', {})
    expect(actor.snapshot().settings.pause_review).toEqual(good)
  })
})

describe('dispatch: caption tracks', () => {
  const CLEAN = { size_px: 54, outline_px: 3, shadow_px: 2 }
  function setup() {
    const idGen = seededGen(); const initial = blankProject(idGen, 'cap')
    const actor = createActor({ idGen, initial, clock: () => '<TS>' })
    return { actor, a: root(initial).tracks[0].id }
  }
  it('add_caption_track creates a Caption track and returns its id', () => {
    const { actor } = setup()
    const r = actor.dispatch('add_caption_track', { cues: [{ start_us: 0, end_us: 1_000_000, text: 'a', style: CLEAN }], comp_w: 1920, comp_h: 1080, label: 'Captions' })
    expect(r.ok).toBe(true)
    const tid = (r as { ok: true; value: string }).value
    const ct = root(actor.snapshot()).tracks.find((t) => t.id === tid)!
    expect([ct.role, ct.layers[0].params.kind]).toEqual(['Caption', 'Text'])
  })
  it('add_caption_track is recorded → undo removes it', () => {
    const { actor } = setup()
    actor.dispatch('add_caption_track', { cues: [{ start_us: 0, end_us: 1_000_000, text: 'a', style: CLEAN }], comp_w: 1920, comp_h: 1080, label: null })
    expect(root(actor.snapshot()).tracks.some((t) => t.role === 'Caption')).toBe(true)
    actor.dispatch('undo', {})
    expect(root(actor.snapshot()).tracks.some((t) => t.role === 'Caption')).toBe(false)
  })
  // ADR 0026: a second import whose cues fit lands on the caption track already
  // there — one track, two commits — and undoing the second leaves the first.
  it('a second add_caption_track packs into the existing caption track; undo peels only its cues', () => {
    const { actor } = setup()
    const first = actor.dispatch('add_caption_track', { cues: [{ start_us: 0, end_us: 1_000_000, text: 'a', style: CLEAN }], comp_w: 1920, comp_h: 1080, label: null })
    const second = actor.dispatch('add_caption_track', { cues: [{ start_us: 2_000_000, end_us: 3_000_000, text: 'b', style: CLEAN }], comp_w: 1920, comp_h: 1080, label: null })
    expect(second).toEqual(first)
    const caps = () => root(actor.snapshot()).tracks.filter((t) => t.role === 'Caption')
    expect(caps()).toHaveLength(1)
    expect(caps()[0].layers).toHaveLength(2)
    actor.dispatch('undo', {})
    expect(caps()).toHaveLength(1)
    expect(caps()[0].layers.map((l) => (l.params as { content: string }).content)).toEqual(['a'])
  })
  // Project-wide restyle over overlapping caption lanes: two cues that overlap
  // lane-pack into TWO caption tracks, so this exercises the cross-track corpus.
  function setupTwoCaptionLanes() {
    const { actor } = setup()
    actor.dispatch('add_caption_track', { cues: [
      { start_us: 0, end_us: 2_000_000, text: 'a', style: CLEAN },
      { start_us: 1_000_000, end_us: 3_000_000, text: 'b', style: CLEAN },
    ], comp_w: 1920, comp_h: 1080, label: null })
    const caps = root(actor.snapshot()).tracks.filter((t) => t.role === 'Caption')
    expect(caps).toHaveLength(2)
    return { actor }
  }
  const sizeOf = (t: { layers: Array<{ params: unknown }> }) =>
    (t.layers[0].params as { font: { size_px: number } }).font.size_px

  it('restyle_captions patches Text layers on EVERY caption track in one entry', () => {
    const { actor } = setupTwoCaptionLanes()
    const lenBefore = actor.historyStatus().len
    const r = actor.dispatch('restyle_captions', { patch: { font_size_px: 72 } })
    expect(r.ok).toBe(true)
    for (const t of root(actor.snapshot()).tracks.filter((t) => t.role === 'Caption')) expect(sizeOf(t)).toBe(72)
    // One atomic command ⇒ exactly one new recorded history entry.
    expect(actor.historyStatus().len).toBe(lenBefore + 1)
  })

  it('restyle_captions is one undo entry that reverts all caption tracks together', () => {
    const { actor } = setupTwoCaptionLanes()
    actor.dispatch('restyle_captions', { patch: { font_size_px: 72 } })
    actor.dispatch('undo', {})
    for (const t of root(actor.snapshot()).tracks.filter((t) => t.role === 'Caption')) expect(sizeOf(t)).toBe(54)
  })

  it('restyle_captions with no caption tracks records nothing (no-op guard)', () => {
    const { actor } = setup()
    const lenBefore = actor.historyStatus().len
    const r = actor.dispatch('restyle_captions', { patch: { font_size_px: 72 } })
    expect(r.ok).toBe(true)
    expect(actor.historyStatus().len).toBe(lenBefore)
  })
})

describe('dispatch: delete_track + move_track', () => {
  it('renderer whole-track reorder preserves content, links and flags with one undo/redo', () => {
    const { actor, aRoll } = fresh()
    const id = (actor.dispatch('add_track', { label: 'Overlays' }) as { ok: true; value: string }).value
    const add = (track: string, start: number) => (actor.dispatch('add_layer', { track, kind: 'color', t_start_us: start, t_end_us: start + 1_000_000 }) as { ok: true; value: string }).value
    const first = add(id, 0)
    add(id, 10_000_000) // offscreen content travels too
    const sibling = add(aRoll, 0)
    actor.dispatch('links_create', { layers: [first, sibling] })
    actor.command('update_track_flags', { trackId: id, patch: { enabled: false } })
    const before = actor.snapshot()
    const len = actor.historyStatus().len
    expect(actor.command('move_track', { trackId: id, newPosition: 0 }).ok).toBe(true)
    const after = actor.snapshot()
    expect(root(after).tracks[0]).toEqual(root(before).tracks.at(-1))
    expect(root(after).links).toEqual(root(before).links)
    expect(root(after).duration_us).toBe(root(before).duration_us)
    expect(actor.historyStatus().len).toBe(len + 1)
    expect(actor.command('project_undo', {}).ok).toBe(true)
    expect(actor.snapshot()).toEqual(before)
    expect(actor.command('project_redo', {}).ok).toBe(true)
    expect(actor.snapshot()).toEqual(after)
  })
  it('deletes a populated linked track in one renderer command and one undo entry', () => {
    const { actor, aRoll } = fresh()
    const t = (actor.dispatch('add_track', { label: 'Titles' }) as { ok: true; value: string }).value
    const add = (track: string, start: number) => (actor.dispatch('add_layer', { track, kind: 'color', t_start_us: start, t_end_us: start + 1_000_000 }) as { ok: true; value: string }).value
    const first = add(t, 0)
    const second = add(t, 1_000_000)
    const survivor = add(aRoll, 0)
    expect(actor.dispatch('links_create', { layers: [first, survivor] }).ok).toBe(true)
    const before = actor.snapshot()
    const len = actor.historyStatus().len
    expect(actor.command('delete_track', { trackId: t, force: true }).ok).toBe(true)
    expect(actor.historyStatus().len).toBe(len + 1)
    expect(root(actor.snapshot()).tracks.some((track) => track.id === t)).toBe(false)
    expect(root(actor.snapshot()).links).toHaveLength(0)
    expect(root(actor.snapshot()).duration_us).toBe(1_000_000)
    expect(root(actor.snapshot()).tracks.flatMap((track) => track.layers).map((layer) => layer.id)).toEqual([survivor])
    expect(actor.command('project_undo', {}).ok).toBe(true)
    expect(actor.snapshot()).toEqual(before)
    expect(root(actor.snapshot()).tracks.find((track) => track.id === t)?.layers.map((layer) => layer.id)).toEqual([first, second])
    expect(actor.command('project_redo', {}).ok).toBe(true)
    expect(root(actor.snapshot()).tracks.some((track) => track.id === t)).toBe(false)
  })
  it('move_track no-op does NOT record (later entity ids unshifted)', () => {
    const idGenA = seededGen(); const a1 = createActor({ initial: blankProject(idGenA, 't'), idGen: idGenA, clock: () => '<TS>' })
    a1.dispatch('move_track', { track: root(a1.snapshot()).tracks[0].id, new_position: 0 }) // no-op
    const idA = (a1.dispatch('add_layer', { track: root(a1.snapshot()).tracks[0].id, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 }) as { ok: true; value: string }).value
    // A control actor that skips the no-op entirely must allocate the SAME layer id.
    const idGenB = seededGen(); const a2 = createActor({ initial: blankProject(idGenB, 't'), idGen: idGenB, clock: () => '<TS>' })
    const idB = (a2.dispatch('add_layer', { track: root(a2.snapshot()).tracks[0].id, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 }) as { ok: true; value: string }).value
    expect(idA).toBe(idB) // no-op move burned no op_id
  })
  it('delete_track removes a custom track; move_track reorders', () => {
    const idGen = seededGen(); const actor = createActor({ initial: blankProject(idGen, 't'), idGen, clock: () => '<TS>' })
    const t = (actor.dispatch('add_track', { label: 'x' }) as { ok: true; value: string }).value
    expect(actor.dispatch('move_track', { track: t, new_position: 0 }).ok).toBe(true)
    expect(root(actor.snapshot()).tracks[0].id).toBe(t)
    expect(actor.dispatch('delete_track', { track: t, force: false }).ok).toBe(true)
    expect(root(actor.snapshot()).tracks.find((x) => x.id === t)).toBeUndefined()
  })
})

describe('replace_state (wholesale swap + history reset)', () => {
  it('resets history to a fresh single-entry stack and clears redo/checkpoints/lock', () => {
    const gen = seededGen()
    const actor = createActor({ initial: blankProject(gen, 'orig'), idGen: gen, clock: () => '<TS>' })
    actor.dispatch('add_track', { label: 'x' })            // cursor 1, len 2
    actor.checkpoint('before replace')
    expect(actor.dispatch('undo', {}).ok).toBe(true)       // the add is now a redo
    expect(actor.historyStatus().can_redo).toBe(true)
    expect(actor.listCheckpoints()).toHaveLength(1)
    actor.lockHistory('busy')
    actor.replaceState(blankProject(gen, 'replaced'))
    const s = actor.historyStatus()
    expect([s.cursor, s.len, s.can_undo, s.can_redo]).toEqual([0, 1, false, false])
    expect(actor.listCheckpoints()).toEqual([])
    expect(s.lock_reason).toBeUndefined()                  // reset clears the lock
    expect(actor.snapshot().metadata.name).toBe('replaced')
  })
  it('a validate-failure leaves history untouched (validate runs first, mints no id)', () => {
    // A control actor runs the same script without the refused replace: the
    // next minted id must match.
    const nextLayerId = (withFailedReplace: boolean): string => {
      const gen = seededGen()
      const actor = createActor({ initial: blankProject(gen, 'orig'), idGen: gen, clock: () => '<TS>' })
      actor.dispatch('add_track', { label: 'x' })
      if (withFailedReplace) {
        const before = actor.snapshot()
        const historyBefore = actor.historyStatus()
        // A link with <2 members violates the link-size invariant (§2.4) → the
        // simplest deterministic ValidationFailed without constructing layer params.
        const bad: Project = blankProject(seededGen(), 'bad')
        root(bad).links = [{ id: '00000000-0000-0000-0000-0000000000b1', members: ['00000000-0000-0000-0000-0000000000a1'] }]
        let thrown: unknown
        try { actor.replaceState(bad) } catch (e) { thrown = e }
        expect(thrown).toMatchObject({ err: { error: 'ValidationFailed' } })
        expect(actor.snapshot()).toEqual(before)
        expect(actor.historyStatus()).toEqual(historyBefore)
      }
      const r = actor.dispatch('add_layer', { track: root(actor.snapshot()).tracks[0].id, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
      expect(r.ok).toBe(true)
      return r.ok ? (r.value as string) : ''
    }
    expect(nextLayerId(true)).toBe(nextLayerId(false))
  })
  it('does not touch modified_at (loading a project is not a dirty edit)', () => {
    const gen = seededGen()
    const actor = createActor({ initial: blankProject(gen, 'orig'), idGen: gen, clock: () => '<TS>' })
    const next = blankProject(gen, 'on-disk')
    next.metadata.modified_at = '2026-01-02T03:04:05Z'
    actor.replaceState(next)
    expect(actor.snapshot().metadata.modified_at).toBe('2026-01-02T03:04:05Z')
  })
})

describe('media-pool mutations dispatch', () => {
  const MID = '00000000-0000-0000-0000-0000000000aa'
  function actorWithMedia() {
    const gen = seededGen()
    const a = createActor({ initial: blankProject(gen, 'm'), idGen: gen, clock: () => '<TS>' })
    a.dispatch('add_media', { id: MID, kind: 'Video', duration_us: 4_000_000 })
    return a
  }

  it('set_media_derivatives: MediaNotFound on bad id', () => {
    const r = actorWithMedia().dispatch('set_media_derivatives', { media: '00000000-0000-0000-0000-0000000000ff', patch: { set_route: { route: 'bypass' } } })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.error.error).toBe('MediaNotFound')
  })
  it('set_media_derivatives: success folds the route on the pool item', () => {
    const a = actorWithMedia()
    // set_route promotes the bypass default to Proxied, then a full master folds in.
    expect(a.dispatch('set_media_derivatives', { media: MID, patch: { set_route: { route: 'proxied', quick_proxy: null, full_proxy: null } } }).ok).toBe(true)
    expect(a.dispatch('set_media_derivatives', { media: MID, patch: { full_proxy_landed: 'media/p.mp4' } }).ok).toBe(true)
    expect(a.snapshot().media_pool[MID].decode_route)
      .toEqual({ route: 'proxied', quick_proxy: null, full_proxy: 'media/p.mp4' })
  })
  it('set_media_workspace_paths: success sets the paths, hash, size and mtime', () => {
    const a = actorWithMedia()
    const paths = { path_abs: 'ws/c.bin', path_rel: 'media/c.bin', file_hash_blake3: 'abc', file_size: 9, file_mtime: 7 }
    expect(a.dispatch('set_media_workspace_paths', { media: MID, paths }).ok).toBe(true)
    expect(a.snapshot().media_pool[MID]).toMatchObject(paths)
  })
  it('set_media_hash: replaces the pool item hash (unrecorded); MediaNotFound for absent id', () => {
    const a = actorWithMedia()
    const len = a.historyStatus().len
    expect(a.dispatch('set_media_hash', { media: MID, file_hash_blake3: 'realhash-abc' }).ok).toBe(true)
    expect(a.snapshot().media_pool[MID].file_hash_blake3).toBe('realhash-abc')
    expect(a.historyStatus().len).toBe(len)
    const r = a.dispatch('set_media_hash', { media: '00000000-0000-0000-0000-0000000000ff', file_hash_blake3: 'x' })
    expect(!r.ok && r.error.error).toBe('MediaNotFound')
  })
  describe('fill_media_levels', () => {
    const OLD = '00000000-0000-0000-0000-0000000000ab'
    /** A video as a build before levels stored it: a video stream, no `level` key. */
    function actorWithOldVideo() {
      const a = actorWithMedia()
      a.dispatch('add_media_item', { media: { ...mediaItemTemplate(OLD, 'Video', 4_000_000),
        metadata: { duration_us: 4_000_000, video: { width: 1920, height: 1080, codec: 'h264' } } } })
      return a
    }
    const video = (a: ReturnType<typeof actorWithMedia>, id: string) => a.snapshot().media_pool[id]?.metadata.video

    it('records a level on an item that has none, without a history entry', () => {
      const a = actorWithOldVideo()
      const len = a.historyStatus().len
      const events: string[] = []
      a.subscribe((e) => events.push(e.summary))
      expect(a.dispatch('fill_media_levels', { levels: { [OLD]: 51 } }).ok).toBe(true)
      expect(video(a, OLD)).toEqual({ width: 1920, height: 1080, codec: 'h264', level: 51 })
      expect(a.historyStatus().len).toBe(len)
      expect(events).toEqual(['Recorded media levels'])
    })
    it('keeps a level already recorded, a null one included, and says nothing', () => {
      const a = actorWithOldVideo()
      a.dispatch('fill_media_levels', { levels: { [OLD]: null } })
      expect(video(a, OLD)).toMatchObject({ level: null })
      const events: string[] = []
      a.subscribe((e) => events.push(e.summary))
      expect(a.dispatch('fill_media_levels', { levels: { [OLD]: 40 } }).ok).toBe(true)
      expect(video(a, OLD)).toMatchObject({ level: null })
      expect(events).toEqual([])
    })
    it('passes over an item with no video stream and an id the pool does not hold', () => {
      const a = actorWithOldVideo()
      const before = a.snapshot().media_pool
      expect(a.dispatch('fill_media_levels', { levels: { [MID]: 51, '00000000-0000-0000-0000-0000000000ff': 51 } }).ok).toBe(true)
      expect(a.snapshot().media_pool).toBe(before)
    })
    it('reaches an item a forced removal dropped, so undo brings it back with its level', () => {
      const a = actorWithOldVideo()
      a.dispatch('add_layer', { track: root(a.snapshot()).tracks[0].id, kind: 'video', media: OLD, src_in_us: 0, src_out_us: 4_000_000, t_start_us: 0, t_end_us: 4_000_000 })
      a.dispatch('remove_media', { media: OLD, force: true })
      a.dispatch('fill_media_levels', { levels: { [OLD]: 51 } })
      expect(a.snapshot().media_pool[OLD]).toBeUndefined()
      a.dispatch('undo', {})
      expect(video(a, OLD)).toMatchObject({ level: 51 })
    })
  })
  it('metadata.modified_at takes the commit timestamp on a recorded edit, and an unrecorded write leaves it', () => {
    const a = actorWithMedia()
    const born = a.snapshot().metadata.modified_at
    expect(born).not.toBe('<TS>')
    expect(a.dispatch('update_project_settings', { patch: { prefer_proxies: true } }).ok).toBe(true)
    expect(a.snapshot().metadata.modified_at, 'setup is not a modification').toBe(born)
    const tA = root(a.snapshot()).tracks[0].id
    expect(a.dispatch('add_layer', { track: tA, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 }).ok).toBe(true)
    expect(a.snapshot().metadata.modified_at).toBe('<TS>')
    expect(a.snapshot().metadata.created_at).toBe(born)
    // Undo returns to the earlier snapshot, stamp included: the state IS what it was.
    a.dispatch('undo', {})
    expect(a.snapshot().metadata.modified_at).toBe(born)
  })
  it('remove_media: MediaInUse when referenced and !force; lists the layer', () => {
    const a = actorWithMedia()
    const lid = (a.dispatch('add_layer', { track: root(a.snapshot()).tracks[0].id, kind: 'video', media: MID, src_in_us: 0, src_out_us: 4_000_000, t_start_us: 0, t_end_us: 4_000_000 }) as { ok: true; value: unknown }).value as string
    const r = a.dispatch('remove_media', { media: MID, force: false })
    expect(!r.ok && r.error.error).toBe('MediaInUse')
    expect(!r.ok && r.error.error === 'MediaInUse' && r.error.referenced_by).toEqual([lid])
  })
  it('remove_media unused: removes from pool, durable across undo', () => {
    const a = actorWithMedia()
    expect(a.dispatch('remove_media', { media: MID, force: false }).ok).toBe(true)
    expect(a.snapshot().media_pool[MID]).toBeUndefined()
    a.dispatch('add_track', {})           // a recorded op to have something to undo
    a.dispatch('undo', {})
    expect(a.snapshot().media_pool[MID], 'unrecorded remove is durable across undo').toBeUndefined()
  })
  it('remove_media force: cascade-deletes referencing layers, recorded (undoable)', () => {
    const a = actorWithMedia()
    const tA = root(a.snapshot()).tracks[0].id
    a.dispatch('add_layer', { track: tA, kind: 'video', media: MID, src_in_us: 0, src_out_us: 4_000_000, t_start_us: 0, t_end_us: 4_000_000 })
    expect(a.dispatch('remove_media', { media: MID, force: true }).ok).toBe(true)
    expect(root(a.snapshot()).tracks[0].layers.length).toBe(0)
    expect(a.snapshot().media_pool[MID]).toBeUndefined()
    a.dispatch('undo', {})
    expect(root(a.snapshot()).tracks[0].layers.length, 'force cascade is undoable').toBe(1)
    expect(a.snapshot().media_pool[MID], 'undo restores media').toBeDefined()
  })

  // The forced cascade is delete_layers' delete, link maintenance included: a
  // bare splice would leave a linked video+audio pair over one media as a link
  // with two dangling members, and the commit would die in validate — the
  // very edit the MediaInUse refusal names.
  describe('remove_media force is delete_layers\' delete, links and lanes included', () => {
    const AV = '00000000-0000-0000-0000-0000000000ab'
    function actorWithAvMedia() {
      const gen = seededGen()
      const a = createActor({ initial: blankProject(gen, 'm'), idGen: gen, clock: () => '<TS>' })
      a.dispatch('add_media', { id: AV, kind: 'Video', duration_us: 4_000_000, with_audio: true })
      return a
    }
    const idOf = (r: ReturnType<ActorHandle['dispatch']>): string => {
      if (!r.ok) throw new Error(JSON.stringify(r.error))
      return r.value as string
    }
    const allLayers = (a: ActorHandle) => root(a.snapshot()).tracks.flatMap((t) => t.layers.map((l) => l.id))

    it('a linked video+audio pair over the SAME media: both layers go, the link goes, one clean commit', () => {
      const a = actorWithAvMedia()
      const tA = root(a.snapshot()).tracks[0].id
      const v = idOf(a.dispatch('add_layer', { track: tA, kind: 'video', media: AV, src_in_us: 0, src_out_us: 4_000_000, t_start_us: 0, t_end_us: 4_000_000 }))
      const au = idOf(a.dispatch('add_layer', { track: tA, kind: 'audio', media: AV, src_in_us: 0, src_out_us: 4_000_000, t_start_us: 0, t_end_us: 4_000_000 }))
      idOf(a.dispatch('links_create', { layers: [v, au] }))
      expect(root(a.snapshot()).links).toHaveLength(1)
      const r = a.dispatch('remove_media', { media: AV, force: true })
      expect(r.ok, r.ok ? '' : JSON.stringify(r.error)).toBe(true)
      expect(allLayers(a)).toEqual([])
      expect(root(a.snapshot()).links).toEqual([])
      expect(a.snapshot().media_pool[AV]).toBeUndefined()
      a.dispatch('undo', {})
      expect(allLayers(a).sort()).toEqual([v, au].sort())
      expect(root(a.snapshot()).links, 'undo restores the link too').toHaveLength(1)
    })

    it('a link shared with an unrelated layer dissolves below two; the partner stays', () => {
      const a = actorWithAvMedia()
      const [tA, tB] = root(a.snapshot()).tracks.map((t) => t.id)
      const v = idOf(a.dispatch('add_layer', { track: tA, kind: 'video', media: AV, src_in_us: 0, src_out_us: 4_000_000, t_start_us: 0, t_end_us: 4_000_000 }))
      const title = idOf(a.dispatch('add_layer', { track: tB, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 }))
      idOf(a.dispatch('links_create', { layers: [v, title] }))
      expect(a.dispatch('remove_media', { media: AV, force: true }).ok).toBe(true)
      expect(allLayers(a)).toEqual([title])
      expect(root(a.snapshot()).links).toEqual([])
    })

    it('the transient lane the cascade empties is pruned, as after delete_layers', () => {
      const a = actorWithAvMedia()
      const lane = idOf(a.dispatch('add_track', {}))
      idOf(a.dispatch('add_layer', { track: lane, kind: 'video', media: AV, src_in_us: 0, src_out_us: 4_000_000, t_start_us: 0, t_end_us: 4_000_000 }))
      expect(a.dispatch('remove_media', { media: AV, force: true }).ok).toBe(true)
      expect(root(a.snapshot()).tracks.map((t) => t.id)).not.toContain(lane)
    })

    it('a referencing layer on a locked lane refuses as TrackLocked, and the media stays', () => {
      const a = actorWithAvMedia()
      const tA = root(a.snapshot()).tracks[0].id
      idOf(a.dispatch('add_layer', { track: tA, kind: 'video', media: AV, src_in_us: 0, src_out_us: 4_000_000, t_start_us: 0, t_end_us: 4_000_000 }))
      expect(a.dispatch('update_track_flags', { track: tA, patch: { locked: true } }).ok).toBe(true)
      const r = a.dispatch('remove_media', { media: AV, force: true })
      expect(!r.ok && r.error.error).toBe('TrackLocked')
      expect(a.snapshot().media_pool[AV]).toBeDefined()
      expect(allLayers(a)).toHaveLength(1)
    })
  })
})

describe('dispatch: attribute-panel timing/envelope ops', () => {
  // The Attribute panel routes Start edits to move_layer, End/duration edits
  // to trim_layer, and label/enabled/locked edits to update_layer. Each edit
  // must record exactly ONE history entry; snapping and link fan-out happen
  // inside the command, not in the panel.
  function setup() {
    const idGen = seededGen()
    const initial = blankProject(idGen, 'attr')
    const a = root(initial).tracks[0].id
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    const mk = (t0: number, t1: number) =>
      (actor.dispatch('add_layer', { track: a, kind: 'color', t_start_us: t0, t_end_us: t1 }) as { ok: true; value: string }).value
    return { actor, a, mk }
  }

  it('move_layer snaps an off-grid Start to the comp frame grid, one undo entry', () => {
    const { actor, a, mk } = setup()
    const l = mk(0, 1_000_000)
    const before = actor.historyStatus().len
    // 500_001 µs sits between frames 15 and 16 at 30 fps; the command snaps.
    const r = actor.dispatch('move_layer', { layer: l, to_track: a, t_start_us: 500_001, escape_link: false })
    expect(r.ok).toBe(true)
    expect(root(actor.snapshot()).tracks[0].layers[0].t_start_us).toBe(500_000)
    expect(root(actor.snapshot()).tracks[0].layers[0].t_end_us).toBe(1_500_000) // duration preserved
    expect(actor.historyStatus().len).toBe(before + 1)
  })

  it('trim_layer Out fans out to an aligned link sibling within the same single undo entry', () => {
    const { actor, mk } = setup()
    const b = root(actor.snapshot()).tracks[1].id
    // Siblings on different tracks sharing the SAME out-edge: the coupled
    // trim fans out (mirrors mutations/trim.test.ts's aligned-set cases).
    const l1 = mk(0, 1_000_000)
    const l2 = (actor.dispatch('add_layer', { track: b, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 }) as { ok: true; value: string }).value
    actor.dispatch('links_create', { layers: [l1, l2], reassign: false })
    const beforeTrim = actor.historyStatus().len
    const r = actor.dispatch('trim_layer', { layer: l1, edge: 'out', new_t_us: 2_000_000, escape_link: false })
    expect(r.ok).toBe(true)
    const tracks = root(actor.snapshot()).tracks
    expect(tracks[0].layers.find((x) => x.id === l1)?.t_end_us).toBe(2_000_000)
    expect(tracks[1].layers.find((x) => x.id === l2)?.t_end_us).toBe(2_000_000)
    expect(actor.historyStatus().len).toBe(beforeTrim + 1)
  })

  it('update_layer (label/enabled/locked) records one undo entry per edit', () => {
    const { actor, mk } = setup()
    const l = mk(0, 1_000_000)
    const before = actor.historyStatus().len
    expect(actor.dispatch('update_layer', { layer: l, patch: { label: 'Card' } }).ok).toBe(true)
    expect(actor.dispatch('update_layer', { layer: l, patch: { enabled: false } }).ok).toBe(true)
    expect(actor.dispatch('update_layer', { layer: l, patch: { locked: true } }).ok).toBe(true)
    const layer = root(actor.snapshot()).tracks[0].layers[0]
    expect(layer.label).toBe('Card')
    expect(layer.enabled).toBe(false)
    expect(layer.locked).toBe(true)
    expect(actor.historyStatus().len).toBe(before + 3)
  })
})

// A track disappears when its last layer leaves it (docs/data-model.md#track).
// Everything here is read off the snapshot rather than the prune helper, because
// a prune that never fires passes every helper-level test — which is exactly how
// the move path spent its whole life as a no-op.
describe('dispatch: emptied-track cleanup', () => {
  function setup() {
    const idGen = seededGen(); const initial = blankProject(idGen, 'prune')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    return { actor, aRoll: root(initial).tracks[0].id, bRoll: root(initial).tracks[1].id }
  }
  type Actor = ReturnType<typeof createActor>
  function value(r: DispatchResult): string {
    if (!r.ok) throw new Error(`dispatch refused: ${JSON.stringify(r.error)}`)
    return r.value as string
  }
  const lanes = (actor: Actor): string[] => root(actor.snapshot()).tracks.map((t) => t.id)
  const addLane = (actor: Actor): string => value(actor.dispatch('add_track', { label: null }))
  const addClip = (actor: Actor, track: string, t0 = 0, t1 = 1_000_000): string =>
    value(actor.dispatch('add_layer', { track, kind: 'color', t_start_us: t0, t_end_us: t1 }))
  const clipsOn = (actor: Actor, track: string) => root(actor.snapshot()).tracks.find((t) => t.id === track)?.layers ?? []

  it('deleting the last layer removes the lane in the same history entry', () => {
    const { actor } = setup()
    const lane = addLane(actor)
    const clip = addClip(actor, lane)
    const before = actor.historyStatus().len
    expect(actor.dispatch('delete_layers', { layers: [clip] }).ok).toBe(true)
    expect(lanes(actor)).not.toContain(lane)
    expect(actor.historyStatus().len).toBe(before + 1)
  })

  it('moving the last layer off a lane removes it and leaves the destination standing', () => {
    const { actor, aRoll } = setup()
    const lane = addLane(actor)
    const clip = addClip(actor, lane)
    const before = actor.historyStatus().len
    expect(actor.dispatch('move_layer', { layer: clip, to_track: aRoll, t_start_us: 2_000_000 }).ok).toBe(true)
    expect(lanes(actor)).not.toContain(lane)
    expect(clipsOn(actor, aRoll).map((l) => l.id)).toEqual([clip])
    expect(actor.historyStatus().len).toBe(before + 1) // cleanup rode along, not a second entry
  })

  it('one undo after a move restores the layer to its previous lane and position', () => {
    const { actor, aRoll } = setup()
    const lane = addLane(actor)
    const clip = addClip(actor, lane, 1_000_000, 2_000_000)
    expect(actor.dispatch('move_layer', { layer: clip, to_track: aRoll, t_start_us: 5_000_000 }).ok).toBe(true)
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(lanes(actor)).toContain(lane)
    expect(clipsOn(actor, lane).map((l) => [l.id, l.t_start_us])).toEqual([[clip, 1_000_000]])
    expect(clipsOn(actor, aRoll)).toHaveLength(0)
  })

  it('a move within one lane leaves it standing — it never stopped holding the layer', () => {
    const { actor } = setup()
    const lane = addLane(actor)
    const clip = addClip(actor, lane)
    expect(actor.dispatch('move_layer', { layer: clip, to_track: lane, t_start_us: 3_000_000 }).ok).toBe(true)
    expect(lanes(actor)).toContain(lane)
    expect(clipsOn(actor, lane).map((l) => l.t_start_us)).toEqual([3_000_000])
  })

  it('a lane born empty survives deletions and moves elsewhere in the project', () => {
    const { actor, aRoll, bRoll } = setup()
    const untouched = addLane(actor) // created, never filled
    const doomed = addClip(actor, aRoll)
    const travelling = addClip(actor, bRoll)
    expect(actor.dispatch('delete_layers', { layers: [doomed] }).ok).toBe(true)
    expect(actor.dispatch('move_layer', { layer: travelling, to_track: aRoll, t_start_us: 0 }).ok).toBe(true)
    expect(lanes(actor)).toContain(untouched)
  })

  it('a locked lane survives — the edit that would empty it is refused first', () => {
    const { actor, aRoll } = setup()
    const lane = addLane(actor)
    const clip = addClip(actor, lane)
    expect(actor.dispatch('update_track_flags', { track: lane, patch: { locked: true } }).ok).toBe(true)
    for (const r of [actor.dispatch('delete_layers', { layers: [clip] }),
      actor.dispatch('move_layer', { layer: clip, to_track: aRoll, t_start_us: 0 })]) {
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error.error).toBe('TrackLocked')
    }
    expect(lanes(actor)).toContain(lane)
    expect(clipsOn(actor, lane)).toHaveLength(1)
  })

  it('reserved A/B-roll lanes survive emptying by either path', () => {
    const { actor, aRoll, bRoll } = setup()
    const onA = addClip(actor, aRoll)
    const onB = addClip(actor, bRoll)
    expect(actor.dispatch('delete_layers', { layers: [onA] }).ok).toBe(true)
    expect(actor.dispatch('move_layer', { layer: onB, to_track: aRoll, t_start_us: 0 }).ok).toBe(true)
    expect(lanes(actor)).toEqual([aRoll, bRoll])
  })

  it('a coupled move prunes only the lane the target left; the sibling keeps its own', () => {
    const { actor, aRoll } = setup()
    const targetLane = addLane(actor)
    const siblingLane = addLane(actor)
    const target = addClip(actor, targetLane)
    const sibling = addClip(actor, siblingLane)
    expect(actor.dispatch('links_create', { layers: [target, sibling], label: null, reassign: false }).ok).toBe(true)
    expect(actor.dispatch('move_layer', { layer: target, to_track: aRoll, t_start_us: 2_000_000 }).ok).toBe(true)
    expect(lanes(actor)).not.toContain(targetLane)
    // The sibling is spliced out of its lane and re-inserted on the SAME lane, so
    // a coupled move can only ever empty the target's.
    expect(clipsOn(actor, siblingLane).map((l) => [l.id, l.t_start_us])).toEqual([[sibling, 2_000_000]])
  })

  it('the lane separate_audio lifts an audio layer onto is a cleanup candidate too', () => {
    const { actor, aRoll } = setup()
    const media = '11111111-1111-1111-1111-111111111111'
    expect(actor.dispatch('add_media', { id: media, kind: 'Audio', duration_us: 1_000_000 }).ok).toBe(true)
    const audio = value(actor.dispatch('add_layer', { track: aRoll, kind: 'audio', media, src_in_us: 0, src_out_us: 1_000_000, t_start_us: 0, t_end_us: 1_000_000 }))
    const lifted = value(actor.dispatch('separate_audio', { layer: audio }))
    expect(lanes(actor)).toContain(lifted)
    expect(actor.dispatch('delete_layers', { layers: [audio] }).ok).toBe(true)
    expect(lanes(actor)).not.toContain(lifted)
  })
})

// delete_layers — the SELECTION's delete, and the marquee's headline gesture.
// The singular form's own behaviour (the lane prune, the link drop) is covered
// above, so what is tested here is only what the BATCH adds: N clips cost one
// entry, a duplicate id is harmless, a refusal takes the whole gesture with it,
// and every lane the batch emptied still goes.
describe('dispatch: delete_layers', () => {
  function setup() {
    const idGen = seededGen(); const initial = blankProject(idGen, 'del-multi')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    return { actor, aRoll: root(initial).tracks[0].id, bRoll: root(initial).tracks[1].id }
  }
  type Actor = ReturnType<typeof createActor>
  function value(r: DispatchResult): string {
    if (!r.ok) throw new Error(`dispatch refused: ${JSON.stringify(r.error)}`)
    return r.value as string
  }
  const lanes = (actor: Actor): string[] => root(actor.snapshot()).tracks.map((t) => t.id)
  const addLane = (actor: Actor): string => value(actor.dispatch('add_track', { label: null }))
  const addClip = (actor: Actor, track: string, t0 = 0, t1 = 1_000_000): string =>
    value(actor.dispatch('add_layer', { track, kind: 'color', t_start_us: t0, t_end_us: t1 }))
  const layerIds = (actor: Actor): string[] => root(actor.snapshot()).tracks.flatMap((t) => t.layers).map((l) => l.id)

  it('deletes a batch spanning two lanes that ONE undo restores', () => {
    const { actor, aRoll, bRoll } = setup()
    const onA = addClip(actor, aRoll)
    const onB = addClip(actor, bRoll)
    const survivor = addClip(actor, aRoll, 2_000_000, 3_000_000)
    const before = JSON.stringify(actor.snapshot())
    const lenBefore = actor.historyStatus().len
    expect(actor.dispatch('delete_layers', { layers: [onA, onB] }).ok).toBe(true)
    expect(layerIds(actor)).toEqual([survivor]) // the unswept clip is untouched
    expect(actor.historyStatus().len - lenBefore).toBe(1) // two layers, two lanes, ONE entry
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(JSON.stringify(actor.snapshot())).toBe(before)
  })

  it('records nothing for an empty batch', () => {
    const { actor, aRoll } = setup()
    addClip(actor, aRoll)
    const before = JSON.stringify(actor.snapshot())
    const lenBefore = actor.historyStatus().len
    expect(actor.dispatch('delete_layers', { layers: [] }).ok).toBe(true)
    expect(JSON.stringify(actor.snapshot())).toBe(before)
    expect(actor.historyStatus().len).toBe(lenBefore) // commit's no-op guard: no id, no entry
  })

  // A link brings its members into the selection, so a set that names one layer
  // twice is a caller bug rather than a user one — and the second applyDeleteLayer
  // for that id throws LayerNotFound, which would spend the whole gesture on it.
  it('deletes a duplicated id once instead of failing the gesture', () => {
    const { actor, aRoll } = setup()
    const clip = addClip(actor, aRoll)
    const lenBefore = actor.historyStatus().len
    expect(actor.dispatch('delete_layers', { layers: [clip, clip] }).ok).toBe(true)
    expect(layerIds(actor)).toEqual([])
    expect(actor.historyStatus().len - lenBefore).toBe(1)
  })

  // Atomicity. The free clip is spliced out of the draft BEFORE the locked one
  // throws, so a recipe that survived the refusal would leave it deleted.
  it('refuses the WHOLE batch when one member sits on a locked lane', () => {
    const { actor, aRoll } = setup()
    const lockedLane = addLane(actor)
    const free = addClip(actor, aRoll)
    const locked = addClip(actor, lockedLane)
    expect(actor.dispatch('update_track_flags', { track: lockedLane, patch: { locked: true } }).ok).toBe(true)
    const before = JSON.stringify(actor.snapshot())
    const lenBefore = actor.historyStatus().len
    const r = actor.dispatch('delete_layers', { layers: [free, locked] })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.error).toBe('TrackLocked')
    expect(JSON.stringify(actor.snapshot())).toBe(before)
    expect(actor.historyStatus().len).toBe(lenBefore)
  })

  it('prunes EVERY lane the batch emptied, inside the one entry', () => {
    const { actor, aRoll } = setup()
    const first = addLane(actor)
    const second = addLane(actor)
    const onFirst = addClip(actor, first)
    const onSecond = addClip(actor, second)
    const kept = addClip(actor, aRoll)
    const lenBefore = actor.historyStatus().len
    expect(actor.dispatch('delete_layers', { layers: [onFirst, onSecond] }).ok).toBe(true)
    expect(lanes(actor)).not.toContain(first)
    expect(lanes(actor)).not.toContain(second)
    expect(layerIds(actor)).toEqual([kept])
    expect(actor.historyStatus().len - lenBefore).toBe(1)
  })
})

// Raise-to-top — the whole of z-order rearrangement
// (docs/features.md#track-placement). Read off the snapshot for the same reason
// the block above is: what matters is that the lane appeared, that the lanes it
// emptied are gone, and that ONE undo puts both back.
describe('dispatch: move to a new track', () => {
  function setup() {
    const idGen = seededGen(); const initial = blankProject(idGen, 'raise')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    return { actor, aRoll: root(initial).tracks[0].id, bRoll: root(initial).tracks[1].id }
  }
  type Actor = ReturnType<typeof createActor>
  function value(r: DispatchResult): string {
    if (!r.ok) throw new Error(`dispatch refused: ${JSON.stringify(r.error)}`)
    return r.value as string
  }
  const lanes = (actor: Actor): string[] => root(actor.snapshot()).tracks.map((t) => t.id)
  const addLane = (actor: Actor): string => value(actor.dispatch('add_track', { label: null }))
  const addClip = (actor: Actor, track: string, t0 = 0, t1 = 1_000_000): string =>
    value(actor.dispatch('add_layer', { track, kind: 'color', t_start_us: t0, t_end_us: t1 }))
  const clipsOn = (actor: Actor, track: string) => root(actor.snapshot()).tracks.find((t) => t.id === track)?.layers ?? []
  const raise = (actor: Actor, layers: string[]): DispatchResult =>
    actor.dispatch('move_layers_to_new_track', { layers })

  it('puts the layer on a new lane at the tail of the vector — the top of the z-stack', () => {
    const { actor, aRoll } = setup()
    const clip = addClip(actor, aRoll, 1_000_000, 2_000_000)
    const before = lanes(actor)
    const newLane = value(raise(actor, [clip]))
    expect(lanes(actor)).toEqual([...before, newLane])
    // A lane change, not a time change.
    expect(clipsOn(actor, newLane).map((l) => [l.id, l.t_start_us, l.t_end_us]))
      .toEqual([[clip, 1_000_000, 2_000_000]])
    expect(clipsOn(actor, aRoll)).toHaveLength(0)
  })

  it('takes the source lane with it when that was its last layer', () => {
    const { actor } = setup()
    const lane = addLane(actor)
    const clip = addClip(actor, lane)
    const before = actor.historyStatus().len
    const newLane = value(raise(actor, [clip]))
    expect(lanes(actor)).not.toContain(lane)
    expect(clipsOn(actor, newLane).map((l) => l.id)).toEqual([clip])
    expect(actor.historyStatus().len).toBe(before + 1) // cleanup rode along
  })

  it('one undo restores both the previous lane and the layer on it', () => {
    const { actor } = setup()
    const lane = addLane(actor)
    const clip = addClip(actor, lane, 2_000_000, 3_000_000)
    const before = actor.historyStatus().len
    const newLane = value(raise(actor, [clip]))
    expect(actor.historyStatus().len).toBe(before + 1) // ONE entry, not two
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(lanes(actor)).toContain(lane)
    expect(lanes(actor)).not.toContain(newLane)
    expect(clipsOn(actor, lane).map((l) => [l.id, l.t_start_us])).toEqual([[clip, 2_000_000]])
  })

  it('lands a two-lane selection on one new lane and takes BOTH source lanes', () => {
    const { actor } = setup()
    const laneA = addLane(actor)
    const laneB = addLane(actor)
    const first = addClip(actor, laneA, 0, 1_000_000)
    const second = addClip(actor, laneB, 2_000_000, 3_000_000)
    const newLane = value(raise(actor, [second, first]))
    expect(lanes(actor)).not.toContain(laneA)
    expect(lanes(actor)).not.toContain(laneB)
    // Inserted t-start-sorted regardless of the order the caller listed them.
    expect(clipsOn(actor, newLane).map((l) => l.id)).toEqual([first, second])
  })

  // The operation the editor wanted at the start: two overlapping overlays, and
  // no way to decide which composites on top. Any order composes from a sequence
  // of raises, and the reason a sequence is affordable is that each raise takes
  // its emptied lane with it — the lane count is flat, not one higher per raise.
  it('restacks two overlapping overlays either way by repeated raises, stranding no lane', () => {
    const { actor, aRoll, bRoll } = setup()
    const lower = addLane(actor)
    const upper = addLane(actor)
    const first = addClip(actor, lower, 0, 2_000_000)
    const second = addClip(actor, upper, 1_000_000, 3_000_000)
    // Later in the vector is higher in the z-stack, so `second` composites on top.
    expect(lanes(actor)).toEqual([aRoll, bRoll, lower, upper])

    const firstOnTop = value(raise(actor, [first]))
    expect(lanes(actor)).toEqual([aRoll, bRoll, upper, firstOnTop])

    const secondOnTop = value(raise(actor, [second]))
    expect(lanes(actor)).toEqual([aRoll, bRoll, firstOnTop, secondOnTop])
    // Both clips still overlap in time and both lanes still carry one.
    expect(clipsOn(actor, firstOnTop).map((l) => l.id)).toEqual([first])
    expect(clipsOn(actor, secondOnTop).map((l) => l.id)).toEqual([second])
  })

  it('leaves a source lane standing when it still holds another layer', () => {
    const { actor } = setup()
    const lane = addLane(actor)
    const raised = addClip(actor, lane, 0, 1_000_000)
    const stays = addClip(actor, lane, 2_000_000, 3_000_000)
    value(raise(actor, [raised]))
    expect(lanes(actor)).toContain(lane)
    expect(clipsOn(actor, lane).map((l) => l.id)).toEqual([stays])
  })

  it('refuses a layer on a locked lane and changes nothing', () => {
    const { actor } = setup()
    const lane = addLane(actor)
    const clip = addClip(actor, lane)
    expect(actor.dispatch('update_track_flags', { track: lane, patch: { locked: true } }).ok).toBe(true)
    const before = lanes(actor)
    const r = raise(actor, [clip])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.error).toBe('TrackLocked')
    expect(lanes(actor)).toEqual(before) // no lane minted, none removed
    expect(clipsOn(actor, lane).map((l) => l.id)).toEqual([clip])
  })

  it('leaves the reserved A/B-roll lane standing when the raise empties it', () => {
    const { actor, aRoll, bRoll } = setup()
    const clip = addClip(actor, aRoll)
    const newLane = value(raise(actor, [clip]))
    expect(lanes(actor)).toEqual([aRoll, bRoll, newLane])
    expect(clipsOn(actor, aRoll)).toHaveLength(0)
  })

  it('refuses a layer id the project does not hold', () => {
    const { actor } = setup()
    const before = lanes(actor)
    const r = raise(actor, ['ghost'])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.error).toBe('LayerNotFound')
    expect(lanes(actor)).toEqual(before)
  })

  // The drop strip's half of the op: the raise carries a landing, so a clip
  // dragged diagonally into the strip arrives where the ghost drew it rather
  // than back where the drag began.
  it('lands the set where the drop strip resolved it', () => {
    const { actor, aRoll } = setup()
    const clip = addClip(actor, aRoll, 1_000_000, 2_000_000)
    const newLane = value(actor.dispatch('move_layers_to_new_track',
      { layers: [clip], anchor_layer_id: clip, t_start_us: 3_000_000 }))
    expect(clipsOn(actor, newLane).map((l) => [l.t_start_us, l.t_end_us])).toEqual([[3_000_000, 4_000_000]])
  })

  // Half a landing is a malformed request, not a defaultable field: the pair
  // is one value that the wire's flat shape happens to carry in two slots.
  it('refuses half a landing and mints no lane', () => {
    const { actor, aRoll } = setup()
    const clip = addClip(actor, aRoll)
    const before = lanes(actor)
    for (const args of [
      { layers: [clip], anchor_layer_id: clip },
      { layers: [clip], t_start_us: 3_000_000 },
    ]) {
      const r = actor.dispatch('move_layers_to_new_track', args)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error.error).toBe('InvalidArgument')
    }
    expect(lanes(actor)).toEqual(before)
  })

  it('names the moved layers AND the new lane in the entry`s affected refs', () => {
    const { actor, aRoll } = setup()
    const clip = addClip(actor, aRoll)
    const newLane = value(raise(actor, [clip]))
    const top = actor.historyView(1).ops.at(-1)!
    expect(top.affected).toEqual([{ kind: 'Layer', id: clip }, { kind: 'Track', id: newLane }])
  })
})

// paste_layers — the whole-link duplicate. The mutation's own geometry (per-
// member lattice, seed-only lane change, all-or-nothing) is pinned in
// mutations/delete-duplicate.test.ts; what is tested here is the ACTOR's half:
// the delta is measured from the seed, N clones cost one entry, the result names
// every pair, and a refusal records nothing.
describe('dispatch: paste_layers', () => {
  function setup() {
    const idGen = seededGen(); const initial = blankProject(idGen, 'paste-multi')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    return { actor, aRoll: root(initial).tracks[0].id, bRoll: root(initial).tracks[1].id }
  }
  type Actor = ReturnType<typeof createActor>
  function value<T>(r: DispatchResult): T {
    if (!r.ok) throw new Error(`dispatch refused: ${JSON.stringify(r.error)}`)
    return r.value as T
  }
  const addClip = (actor: Actor, track: string, t0 = 0, t1 = 1_000_000): string =>
    value(actor.dispatch('add_layer', { track, kind: 'color', t_start_us: t0, t_end_us: t1 }))
  const layers = (actor: Actor) => root(actor.snapshot()).tracks.flatMap((t) => t.layers)
  type Clones = { clones: { source: string; clone: string }[] }

  it('records ONE entry for a two-layer paste, links the clones, and one undo removes both', () => {
    const { actor, aRoll, bRoll } = setup()
    const v = addClip(actor, aRoll, 1_000_000, 2_000_000)
    const a = addClip(actor, bRoll, 1_000_000, 2_000_000)
    const before = JSON.stringify(actor.snapshot())
    const lenBefore = actor.historyStatus().len
    // `t_start_us` is the SEED's new start: 4 s → delta +3 s for every member.
    const r = value<Clones>(actor.dispatch('paste_layers', { layers: [v, a], t_start_us: 4_000_000, target_track_id: null }))
    expect(r.clones.map((c) => c.source)).toEqual([v, a])
    const clones = r.clones.map((c) => c.clone)
    expect(layers(actor)).toHaveLength(4)
    for (const c of clones) expect(layers(actor).find((l) => l.id === c)!.t_start_us).toBe(4_000_000)
    expect(root(actor.snapshot()).links).toHaveLength(1)
    expect([...root(actor.snapshot()).links[0].members].sort()).toEqual([...clones].sort())
    expect(actor.historyStatus().len - lenBefore).toBe(1)
    const head = actor.historyView(1).ops.at(-1)!
    expect(head.summary).toBe('Duplicated 2 clips')
    expect(head.label_key).toBe('history.layer.paste_multi')
    expect(head.label_args).toEqual({ count: 2 })
    expect(head.affected.map((x) => x.id).sort()).toEqual([...clones].sort())
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(JSON.stringify(actor.snapshot())).toBe(before)
  })

  it('refuses the whole gesture on a destination collision and records nothing', () => {
    const { actor, aRoll, bRoll } = setup()
    const v = addClip(actor, aRoll, 0, 1_000_000)
    const a = addClip(actor, bRoll, 0, 1_000_000)
    addClip(actor, bRoll, 3_000_000, 4_000_000) // sits where `a`'s clone would land
    const before = JSON.stringify(actor.snapshot())
    const lenBefore = actor.historyStatus().len
    const r = actor.dispatch('paste_layers', { layers: [v, a], t_start_us: 3_000_000, target_track_id: null })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.error).toBe('ValidationFailed')
    expect(JSON.stringify(actor.snapshot())).toBe(before)
    expect(actor.historyStatus().len).toBe(lenBefore)
  })

  it('rejects an empty set — there is no seed to measure the delta from', () => {
    const { actor } = setup()
    const r = actor.dispatch('paste_layers', { layers: [], t_start_us: 0, target_track_id: null })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.error).toBe('InvalidArgument')
  })

  it('rides the renderer channel with camelCase args and the MCP tool with snake_case', () => {
    const { actor, aRoll, bRoll } = setup()
    const v = addClip(actor, aRoll, 0, 1_000_000)
    const a = addClip(actor, bRoll, 0, 1_000_000)
    const viaChannel = actor.command('paste_layers', { layerIds: [v, a], tStartUs: 2_000_000 })
    expect(viaChannel.ok).toBe(true)
    if (viaChannel.ok) expect((viaChannel.value as Clones).clones).toHaveLength(2)
    const viaMcp = actor.mcpCall('paste_layers', JSON.stringify({ layer_ids: [v, a], t_start_us: 4_000_000 }))
    expect(viaMcp.ok).toBe(true)
    if (viaMcp.ok) {
      const parsed = JSON.parse(viaMcp.result.content[0].text) as Clones
      expect(parsed.clones.map((c) => c.source)).toEqual([v, a])
    }
    expect(layers(actor)).toHaveLength(6)
    expect(root(actor.snapshot()).links).toHaveLength(2)
  })
})

// set_layers_enabled — the `enabled` fan-out's actor half: the set arrives
// resolved, N toggles cost one entry, and the label names the direction.
describe('dispatch: set_layers_enabled', () => {
  function setup() {
    const idGen = seededGen(); const initial = blankProject(idGen, 'enabled-multi')
    const actor = createActor({ initial, idGen, clock: () => '<TS>' })
    return { actor, aRoll: root(initial).tracks[0].id, bRoll: root(initial).tracks[1].id }
  }
  type Actor = ReturnType<typeof createActor>
  const addClip = (actor: Actor, track: string): string => {
    const r = actor.dispatch('add_layer', { track, kind: 'color', t_start_us: 0, t_end_us: 1_000_000 })
    if (!r.ok) throw new Error(JSON.stringify(r.error))
    return r.value as string
  }
  const enabledOf = (actor: Actor) => root(actor.snapshot()).tracks.flatMap((t) => t.layers).map((l) => l.enabled)

  it('toggles two layers in ONE entry, and one undo re-enables both', () => {
    const { actor, aRoll, bRoll } = setup()
    const v = addClip(actor, aRoll); const a = addClip(actor, bRoll)
    const lenBefore = actor.historyStatus().len
    expect(actor.dispatch('set_layers_enabled', { layers: [v, a], enabled: false }).ok).toBe(true)
    expect(enabledOf(actor)).toEqual([false, false])
    expect(actor.historyStatus().len - lenBefore).toBe(1)
    const head = actor.historyView(1).ops.at(-1)!
    expect(head.summary).toBe('Disabled 2 clips')
    expect(head.label_key).toBe('history.layer.disabled_multi')
    expect(head.label_args).toEqual({ count: 2 })
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(enabledOf(actor)).toEqual([true, true])
    expect(actor.dispatch('set_layers_enabled', { layers: [v, a], enabled: true }).ok).toBe(true)
    expect(actor.historyStatus().len - lenBefore).toBe(1) // already enabled: the no-op guard records nothing
  })

  it('refuses the whole set on a layer or track lock and records nothing', () => {
    const { actor, aRoll, bRoll } = setup()
    const v = addClip(actor, aRoll); const a = addClip(actor, bRoll)
    expect(actor.dispatch('update_layer', { layer: v, patch: { locked: true } }).ok).toBe(true)
    expect(actor.dispatch('set_layers_enabled', { layers: [v, a], enabled: false }).ok).toBe(false)
    expect(enabledOf(actor)).toEqual([true, true])
    expect(actor.dispatch('update_layer', { layer: v, patch: { locked: false } }).ok).toBe(true)
    expect(actor.dispatch('update_track_flags', { track: bRoll, patch: { locked: true } }).ok).toBe(true)
    const lenBefore = actor.historyStatus().len
    const r = actor.dispatch('set_layers_enabled', { layers: [v, a], enabled: true })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.error).toBe('TrackLocked')
    expect(enabledOf(actor)).toEqual([true, true])
    expect(actor.historyStatus().len).toBe(lenBefore)
  })

  it('rides the renderer channel and the MCP tool; a non-boolean rejects at the boundary', () => {
    const { actor, aRoll, bRoll } = setup()
    const v = addClip(actor, aRoll); const a = addClip(actor, bRoll)
    expect(actor.command('set_layers_enabled', { layerIds: [v, a], enabled: false }).ok).toBe(true)
    expect(enabledOf(actor)).toEqual([false, false])
    expect(actor.mcpCall('set_layer_flags', JSON.stringify({ layer_ids: [v, a], enabled: true })).ok).toBe(true)
    expect(enabledOf(actor)).toEqual([true, true])
    const bad = actor.mcpCall('set_layer_flags', JSON.stringify({ layer_ids: [v], enabled: 'no' }))
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.error.code).toBe('invalid_params')
  })
})

describe('creation defaults follow the target composition', () => {
  // The single-lattice invariant pins fps, sample rate and channels across every
  // composition but NOT the canvas, so a Group is free to be a different size.
  // A default derived from the root is therefore only coincidentally right, and
  // wrong the moment the target track lives inside a smaller Group.
  function inGroup() {
    const idGen = seededGen()
    const { p, groupId, innerTrackId } = groupedProject(idGen, 'scoped')
    group(p, groupId).width = 640
    group(p, groupId).height = 360
    const actor = createActor({ initial: p, idGen, clock: () => '<TS>' })
    return { actor, groupId, innerTrackId, rootTrackId: root(p).tracks[0].id }
  }

  it('centres a text layer on the Group frame, not the root frame', () => {
    const { actor, groupId, innerTrackId } = inGroup()
    const r = actor.dispatch('add_layer', { track: innerTrackId, kind: 'text', t_start_us: 2_000_000, t_end_us: 3_000_000 })
    expect(r.ok).toBe(true)
    const added = group(actor.snapshot(), groupId).tracks[0].layers.at(-1)!
    expect(added.params.kind).toBe('Text')
    if (added.params.kind !== 'Text') return
    expect([added.params.transform.position.x, added.params.transform.position.y]).toEqual([
      { mode: 'Static', value: 320 },
      { mode: 'Static', value: 180 },
    ])
  })

  it('sizes a color layer to the Group frame', () => {
    const { actor, groupId, innerTrackId } = inGroup()
    actor.dispatch('add_layer', { track: innerTrackId, kind: 'color', t_start_us: 2_000_000, t_end_us: 3_000_000 })
    const added = group(actor.snapshot(), groupId).tracks[0].layers.at(-1)!
    if (added.params.kind !== 'Color') throw new Error('expected a Color layer')
    expect([added.params.width, added.params.height]).toEqual([640, 360])
  })

  it('still reads the root frame for a root track', () => {
    const { actor, rootTrackId } = inGroup()
    actor.dispatch('add_layer', { track: rootTrackId, kind: 'text', t_start_us: 2_000_000, t_end_us: 3_000_000 })
    const added = root(actor.snapshot()).tracks[0].layers.at(-1)!
    if (added.params.kind !== 'Text') throw new Error('expected a Text layer')
    expect(added.params.transform.position.x).toEqual({ mode: 'Static', value: 960 })
  })

  it('reports the unknown track rather than sizing against a guess', () => {
    const { actor } = inGroup()
    const r = actor.dispatch('add_layer', { track: 'ghost', kind: 'text', t_start_us: 0, t_end_us: 1_000_000 })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.error).toBe('TrackNotFound')
  })
})

// The media pool's Group drop at all three surfaces — dispatch, the renderer
// channel, `add_layers` — because this is the one creation op whose scope
// argument is a cross-check AND whose subject is a composition too (ADR 0052).
describe('dispatch: add_group_layer', () => {
  function withOneGroup() {
    const idGen = seededGen()
    const { p, groupId, innerTrackId } = groupedProject(idGen, 'place')
    const actor = createActor({ initial: p, idGen, clock: () => '<TS>' })
    return { actor, groupId, innerTrackId, rootTrackId: root(p).tracks[0].id }
  }
  const placedIn = (actor: ReturnType<typeof withOneGroup>['actor'], trackId: string) =>
    root(actor.snapshot()).tracks.find((t) => t.id === trackId)!.layers

  it('records one layer-add row, and one undo takes the instance without the composition', () => {
    const { actor, groupId, rootTrackId } = withOneGroup()
    const compositions = Object.keys(actor.snapshot().compositions).length
    const len = actor.historyStatus().len
    const r = actor.dispatch('add_group_layer', { source_composition: groupId, track: rootTrackId, t_start_us: 2_000_000 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(actor.historyStatus().len).toBe(len + 1)
    expect(actor.historyView(1).ops[0]).toMatchObject({
      summary: 'Added clip', label_key: 'history.layer.add', affected: [{ kind: 'Layer', id: r.value as string }],
    })
    expect(placedIn(actor, rootTrackId).map((l) => l.id)).toEqual([r.value])

    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(placedIn(actor, rootTrackId)).toEqual([])
    // The composition outlives the instance: it was never this op's to create.
    expect(Object.keys(actor.snapshot().compositions)).toHaveLength(compositions)
  })

  it('takes the scope as a cross-check: the matching id passes, another composition names the mismatch', () => {
    const { actor, groupId, rootTrackId, innerTrackId } = withOneGroup()
    const rootId = actor.snapshot().root_id
    expect(actor.dispatch('add_group_layer', { source_composition: groupId, track: rootTrackId, t_start_us: 2_000_000, composition_id: rootId }).ok).toBe(true)

    const before = actor.snapshot()
    const mismatch = actor.dispatch('add_group_layer', { source_composition: groupId, track: rootTrackId, t_start_us: 6_000_000, composition_id: groupId })
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.error).toMatchObject({ error: 'InvalidArgument', field: 'track_id' })
    const absent = '00000000-0000-7000-8000-0000000000ff'
    expect(actor.dispatch('add_group_layer', { source_composition: groupId, track: innerTrackId, t_start_us: 6_000_000, composition_id: absent }))
      .toEqual({ ok: false, error: { error: 'CompositionNotFound', composition: absent } })
    expect(actor.snapshot()).toEqual(before)
  })

  it('refuses a composition that would contain itself, recording nothing', () => {
    const { actor, groupId, innerTrackId } = withOneGroup()
    const before = actor.snapshot()
    const len = actor.historyStatus().len
    const r = actor.dispatch('add_group_layer', { source_composition: groupId, track: innerTrackId, t_start_us: 2_000_000 })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toEqual({ error: 'ValidationFailed', detail: { rule: 'CompositionCycle', path: [groupId, groupId] } })
    expect(actor.snapshot()).toEqual(before)
    expect(actor.historyStatus().len).toBe(len)
  })

  it('the renderer channel and add_layers place the same Group layer', () => {
    const { actor, groupId, rootTrackId } = withOneGroup()
    const viaChannel = actor.command('add_group_layer', {
      sourceCompositionId: groupId, trackId: rootTrackId, tStartUs: 2_000_000, compositionId: actor.snapshot().root_id,
    })
    expect(viaChannel.ok).toBe(true)

    const viaMcp = actor.mcpCall('add_layers', JSON.stringify({ layers: [{ track_id: rootTrackId, t_start_us: 6_000_000, content: { kind: 'group', composition_id: groupId } }] }))
    expect(viaMcp.ok).toBe(true)
    if (!viaMcp.ok) return
    const layerId = (JSON.parse(viaMcp.result.content[0]!.text) as { layers: Array<{ layer_id: string }> }).layers[0]!.layer_id
    expect(placedIn(actor, rootTrackId).map((l) => l.id)).toEqual([viaChannel.ok ? viaChannel.value : null, layerId])
    // Both instances point at the one composition.
    for (const l of placedIn(actor, rootTrackId)) {
      if (l.params.kind !== 'CompositionRef') throw new Error('expected a Group layer')
      expect(l.params.composition).toBe(groupId)
    }
  })
})

describe('actor commit pipeline: the marker reconcile', () => {
  const MEDIA_M = '00000000-0000-0000-0000-0000000000bb'
  const BLUE = { r: 0, g: 128, b: 255, a: 255 }

  /** Root with a clip at `[1 s, 3 s)` over source `[2 s, 4 s)` on the lane
   *  `track` names, and one marker anchored to it at source 3 s — which derives
   *  to 2 s. Authored before the actor exists, so the reconcile cases below
   *  start from a tie rather than from the commit that made one. */
  function anchoredClip(p: Project, gen: ReturnType<typeof seededGen>, track: string, label: string) {
    const clip = applyAddLayer(p, gen, track, videoClipParams(MEDIA_M, 2_000_000, 4_000_000), 1_000_000, 3_000_000)
    const marker = applyAddMarker(p, gen, 2_000_000, null, label, BLUE, null, '', { layer: clip, src_us: 3_000_000 })
    return { clip, marker }
  }
  function withMedia() {
    const gen = seededGen()
    const p = blankProject(gen, 'am')
    p.media_pool[MEDIA_M] = mediaItemTemplate(MEDIA_M, 'Video', 10_000_000)
    return { p, gen, aRoll: root(p).tracks[0].id, bRoll: root(p).tracks[1].id }
  }

  it('an edit that touches nothing marker-shaped still re-derives a stale t_us — the reconcile runs on EVERY commit', () => {
    const { p, gen, aRoll } = withMedia()
    anchoredClip(p, gen, aRoll, 'cut')
    root(p).markers[0].t_us = 500_000 // a cache the anchor disagrees with
    const actor = createActor({ initial: p, idGen: gen, clock: () => '<TS>' })
    expect(actor.dispatch('add_track', {}).ok).toBe(true)
    expect(root(actor.snapshot()).markers[0].t_us).toBe(2_000_000)
  })

  it('a reconcile drop reaches the emitLog seam as one Project row', () => {
    const { p, gen, aRoll } = withMedia()
    const { clip, marker } = anchoredClip(p, gen, aRoll, 'cut')
    const logged: ActorLogEntry[] = []
    const actor = createActor({ initial: p, idGen: gen, clock: () => '<TS>', emitLog: (e) => logged.push(e) })
    expect(actor.dispatch('delete_layers', { layers: [clip] }).ok).toBe(true)
    expect(logged.map((e) => e.details)).toEqual([
      { kind: 'MarkerReconcileDrop', marker, composition: root(p).id, layer: clip, label: 'cut' },
    ])
  })

  // The tie's own two commands. `attach_marker` writes the anchor and the SAME
  // commit's reconcile derives the time from it; `detach_marker` is the one way
  // back out, and what it leaves behind is an ordinary free marker.
  it('an attached marker follows its clip; a detached one stops following and keeps its frame', () => {
    const { p, gen, aRoll } = withMedia()
    const clip = applyAddLayer(p, gen, aRoll, videoClipParams(MEDIA_M, 2_000_000, 4_000_000), 1_000_000, 3_000_000)
    const actor = createActor({ initial: p, idGen: gen, clock: () => '<TS>' })
    const add = actor.dispatch('add_marker', { t_us: 2_000_000, label: 'cut' })
    expect(add.ok).toBe(true)
    const marker = add.ok ? (add.value as string) : ''

    expect(actor.dispatch('attach_marker', { marker, layer: clip }).ok).toBe(true)
    // The tie names where the mark already sat, so attaching alone moves nothing.
    expect(root(actor.snapshot()).markers[0]).toMatchObject({ t_us: 2_000_000, anchor: { layer: clip, src_us: 3_000_000 } })

    expect(actor.dispatch('move_layer', { layer: clip, to_track: aRoll, t_start_us: 4_000_000 }).ok).toBe(true)
    expect(root(actor.snapshot()).markers[0].t_us).toBe(5_000_000)

    expect(actor.dispatch('detach_marker', { marker }).ok).toBe(true)
    expect(root(actor.snapshot()).markers[0]).toMatchObject({ t_us: 5_000_000, anchor: null })
    expect(actor.dispatch('move_layer', { layer: clip, to_track: aRoll, t_start_us: 1_000_000 }).ok).toBe(true)
    expect(root(actor.snapshot()).markers[0].t_us).toBe(5_000_000)
  })

  it('add_marker carries its anchor into the ONE commit that creates the marker', () => {
    const { p, gen, aRoll } = withMedia()
    const clip = applyAddLayer(p, gen, aRoll, videoClipParams(MEDIA_M, 2_000_000, 4_000_000), 1_000_000, 3_000_000)
    const actor = createActor({ initial: p, idGen: gen, clock: () => '<TS>' })
    const before = actor.historyStatus().len
    expect(actor.dispatch('add_marker', { t_us: 2_000_000, label: 'cut', anchor: { layer: clip, src_us: 3_000_000 } }).ok).toBe(true)
    expect(actor.historyStatus().len).toBe(before + 1)
    expect(root(actor.snapshot()).markers[0].anchor).toEqual({ layer: clip, src_us: 3_000_000 })
    // One commit, so ONE undo takes the mark and its tie back together.
    expect(actor.dispatch('undo', {}).ok).toBe(true)
    expect(root(actor.snapshot()).markers).toEqual([])
  })

  it('a refused attach reaches the caller as a CommandError and commits nothing', () => {
    const { p, gen, aRoll, bRoll } = withMedia()
    const clip = applyAddLayer(p, gen, aRoll, videoClipParams(MEDIA_M, 2_000_000, 4_000_000), 1_000_000, 3_000_000)
    const color = applyAddLayer(p, gen, bRoll, colorParams({ r: 1, g: 2, b: 3, a: 255 }, 16, 9), 1_000_000, 3_000_000)
    const actor = createActor({ initial: p, idGen: gen, clock: () => '<TS>' })
    const add = actor.dispatch('add_marker', { t_us: 2_000_000, label: 'cut' })
    const marker = add.ok ? (add.value as string) : ''
    const before = actor.historyStatus().len
    const r = actor.dispatch('attach_marker', { marker, layer: color })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatchObject({ error: 'WrongLayerKind', layer: color })
    expect(actor.historyStatus().len).toBe(before)
    expect(root(actor.snapshot()).markers[0].anchor).toBeNull()
    // The same marker on a clip that DOES carry a window is accepted.
    expect(actor.dispatch('attach_marker', { marker, layer: clip }).ok).toBe(true)
  })

  it('a commit that fails validate logs nothing, even though the reconcile already recorded a drop', () => {
    // `stray`'s marker anchors a layer exiled into a Group — the state the
    // reconcile deliberately declines to repair by dropping, because the layer
    // is alive and only the move that should have carried the marker is at
    // fault. Every commit therefore fails validate, which is exactly the setup
    // this rule needs: the drop of `doomed`'s marker happens inside produce()
    // and must reach neither the history nor the log.
    const { p: p0, gen, aRoll, bRoll } = withMedia()
    const stray = anchoredClip(p0, gen, aRoll, 'stray')
    const doomed = anchoredClip(p0, gen, bRoll, 'doomed')
    const { p, groupId } = withGroup(p0, gen)
    const lane = p.compositions[p.root_id].tracks.find((t) => t.id === aRoll)!
    p.compositions[groupId].tracks[0].layers.push(lane.layers.pop()!)
    const logged: ActorLogEntry[] = []
    const actor = createActor({ initial: p, idGen: gen, clock: () => '<TS>', emitLog: (e) => logged.push(e) })
    const before = actor.snapshot()
    const r = actor.dispatch('delete_layers', { layers: [doomed.clip] })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatchObject({ error: 'ValidationFailed', detail: { rule: 'MarkerAnchorNotInComposition' } })
    expect(actor.snapshot()).toBe(before)
    expect(root(actor.snapshot()).markers.map((m) => m.id)).toEqual([stray.marker, doomed.marker])
    expect(logged).toEqual([])
  })
})
