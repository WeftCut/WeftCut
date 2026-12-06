import { contentAt, sourceIn, sourceOut, writeSourceWindow } from '../../../renderer/layerTiming'
import { exactTime } from '../../../renderer/timeMapping'
// apps/desktop/src/main/state/mutations/split.ts
import type { Animated, Keyframe, LayerParams, Project, Uuid } from '../model'
import type { IdGen } from '../ids'
import { sourceInstantHibernating } from '../summary'
import { frameGrid, snapOnGrid } from '../snap'
import { CommandFailure } from '../errors'
import { cloneLayer, hasSourceWindow, locateLayerIn, requireLayer } from './helpers'
import { linkSiblingsExcluding, checkLinkLock } from './links'
import { forEachAnimatedF64, forEachAnimatedRgba, retainKeyframes, shiftKeyframes, firstKeyframeValue, lastKeyframeValue, collapseToStatic } from './animated'

/** Partition one Animated<T> track for a split at the
 *  clip-local `splitOffset`. LEFT keeps t<=offset; RIGHT keeps t>offset, rebased
 *  by -offset. An emptied Keyframed half collapses to Static at the boundary value
 *  (LEFT→first, RIGHT→last). */
function splitTrackHalf<T>(a: Animated<T>, splitOffset: number, right: boolean): void {
  const boundary = right ? lastKeyframeValue(a) : firstKeyframeValue(a)
  if (right) { retainKeyframes(a, (t) => t > splitOffset); shiftKeyframes(a, -splitOffset) }
  else { retainKeyframes(a, (t) => t <= splitOffset) }
  if (a.mode === 'Keyframed' && (a.value as Keyframe<T>[]).length === 0 && boundary !== null) collapseToStatic(a, boundary)
}

/** A fade, and a text's entrance or exit preset, belongs to the end of the
 *  clip it plays at, so the half that does not hold that end plays without
 *  it: an edge a cut makes plays straight, whether the other side stays or the
 *  same edit removes it (docs/features.md#split-at-the-playhead). A fade
 *  longer than the half that keeps it still ramps from that half's own edge. */
function dropEndAnimation(params: LayerParams, end: 'in' | 'out'): void {
  if (params.kind === 'Text') {
    if (end === 'in') params.intro = null
    else params.outro = null
    return
  }
  if (!('fade_in_us' in params)) return
  if (end === 'in') params.fade_in_us = 0
  else params.fade_out_us = 0
  const phase = params.fade_phase
  if (phase === undefined) return
  phase[end] = { num: 0, den: 1 }
  if (phase.in.num === 0 && phase.out.num === 0) delete params.fade_phase
}

/** Which half of a cut keeps the layer's id; the other half draws a fresh one.
 *  The id carries identity: the selection and history stay with the half that
 *  keeps it, so an edit that cuts and then deletes one half keeps the id on the
 *  half that survives (`applyRippleDeletePart`). A plain split keeps it on the
 *  left. What is attached to one end of the clip, or to one moment of it, goes
 *  with the half holding that end or moment instead (`splitSingleLayer`). */
export type SplitKeep = 'left' | 'right'

/** The two halves one layer was cut into. */
export interface SplitHalves { left: Uuid; right: Uuid }

/** Whether both sides of a cut stay, which decides where an anchored marker
 *  goes. `through`: they do, and a marker goes to the half that shows its
 *  source instant. `edge`: the same edit removes one side, so every anchored
 *  marker stays on the id, asleep where the kept side no longer shows it
 *  (docs/features.md#delete-start-or-end). Fades and text presets do not
 *  depend on it: every cut drops the one at the cut from both halves
 *  (`dropEndAnimation`). */
export type SplitCut = 'through' | 'edge'

/** Single-layer split (link-unaware). The `keep` half reuses the original id,
 *  the other gets a fresh one; the right half is inserted at li+1. */
function splitSingleLayer(p: Project, idGen: IdGen, id: Uuid, atTUsRaw: number, keep: SplitKeep, cut: SplitCut): SplitHalves {
  const { comp: c, track, layer: original, layerIndex: li } = requireLayer(p, id)
  // The cut resolves on the frame grid, so a linked A/V split cuts both members
  // at the same instant.
  const atTUs = snapOnGrid(atTUsRaw, frameGrid(c.fps))
  if (atTUs <= original.t_start_us || atTUs >= original.t_end_us) throw new CommandFailure({ error: 'SplitOutsideLayer', layer: id, at_t: atTUs })
  const splitOffset = atTUs - original.t_start_us

  // RIGHT half — [atTUs, original.t_end]. A source window (media or a
  // Group's composition) is divided at the same offset: at speed 1 the source
  // and the timeline advance together.
  const right = cloneLayer(original)
  right.id = idGen()
  right.t_start_us = atTUs
  right.t_end_us = original.t_end_us
  // Split does not re-derive the Motif content cap (no MotifCatalog reaches here;
  // `resolveMotifMaxDurUs` owns it), so a Motif's src_in_us is not rebased.
  if (hasSourceWindow(right.params) || right.params.kind === 'Motif' || right.params.kind === 'ImageOverlay')
    writeSourceWindow(right.params, contentAt(original.params, exactTime(splitOffset)), sourceOut(original));
  const rightProgress='transform' in right.params && right.params.transform.position.mode==='Path'?right.params.transform.position.progress:null
  forEachAnimatedF64(right.params, (a) => { if(a===rightProgress || 'time_map' in original.params) shiftKeyframes(a,-splitOffset); else splitTrackHalf(a, splitOffset, true) })
  forEachAnimatedRgba(right.params, (a) => 'time_map' in original.params ? shiftKeyframes(a, -splitOffset) : splitTrackHalf(a, splitOffset, true))
  for (const effect of right.effects) for (const track of Object.values(effect.params)) shiftKeyframes(track, -splitOffset)

  // LEFT half — [original.t_start, atTUs].
  const left = cloneLayer(original)
  left.t_end_us = atTUs
  if (hasSourceWindow(left.params) || left.params.kind === 'Motif' || left.params.kind === 'ImageOverlay')
    writeSourceWindow(left.params, sourceIn(original.params), contentAt(original.params, exactTime(splitOffset)));
  const leftProgress='transform' in left.params && left.params.transform.position.mode==='Path'?left.params.transform.position.progress:null
  forEachAnimatedF64(left.params, (a) => { if(a!==leftProgress && !('time_map' in original.params)) splitTrackHalf(a, splitOffset, false) })
  forEachAnimatedRgba(left.params, (a) => { if (!('time_map' in original.params)) splitTrackHalf(a, splitOffset, false) })

  if (keep === 'right') { left.id = right.id; right.id = id }
  track.layers[li] = left
  track.layers.splice(li + 1, 0, right)
  // What is attached to part of the clip goes to the half holding that part,
  // whichever half kept the id. A transition sits on its incoming clip's start
  // and its outgoing clip's end; a cut inside the overlap still leaves both
  // halves over the partner, and validate refuses it (ADR 0035). A fade or a
  // text preset sits on the end it plays at. Through a cut (`SplitCut`), an
  // anchored marker sits on its source instant: it moves only when the other
  // half shows that instant, so one already asleep stays with the id.
  for (const tr of c.transitions) {
    if (tr.to_layer === id) tr.to_layer = left.id
    if (tr.from_layer === id) tr.from_layer = right.id
  }
  dropEndAnimation(left.params, 'out')
  dropEndAnimation(right.params, 'in')
  if (cut === 'through') {
    const [kept, other] = keep === 'left' ? [left, right] : [right, left]
    for (const m of c.markers) {
      if (m.anchor?.layer === id && sourceInstantHibernating(m.anchor, kept) && !sourceInstantHibernating(m.anchor, other))
        m.anchor.layer = other.id
    }
  }
  return { left: left.id, right: right.id }
}

/** Split with link spanning fan-out, partitioning the link at the cut. The
 *  target's halves; `applySplitLinked` has every member's. */
export function applySplitLayer(p: Project, idGen: IdGen, id: Uuid, atTUsRaw: number, escapeLink: boolean, cut: SplitCut = 'through'): SplitHalves {
  return applySplitLinked(p, idGen, id, atTUsRaw, escapeLink, 'left', 'partition', cut)[0]
}

/** What a split does to the link of the layers it cuts. `partition` (Split)
 *  divides it at the cut: the side holding the original ids keeps the link's
 *  id, and the other side's members, when two or more, form a new link.
 *  `whole` (Delete start/end) adds the fresh halves to the one link, so the
 *  ripple that follows sees every member it moves or leaves as linked to the
 *  clip, and what is left after the delete is still that link. */
export type SplitLinkMode = 'partition' | 'whole'

/** Split with link spanning fan-out. Returns the halves of every layer the cut
 *  went through, the target's first; `linkMode` says what becomes of the link,
 *  `cut` whether both sides of it stay, for every member alike. */
export function applySplitLinked(p: Project, idGen: IdGen, id: Uuid, atTUsRaw: number, escapeLink: boolean, keep: SplitKeep, linkMode: SplitLinkMode, cut: SplitCut): SplitHalves[] {
  // Pre-flight on the target.
  const target = requireLayer(p, id)
  const c = target.comp
  if (target.track.locked) throw new CommandFailure({ error: 'TrackLocked', track: target.track.id })
  const tgt = target.layer
  // Snapped for the pre-flight + containment tests; each spanning sibling is cut
  // at this same `atTUs`.
  const atTUs = snapOnGrid(atTUsRaw, frameGrid(c.fps))
  if (atTUs <= tgt.t_start_us || atTUs >= tgt.t_end_us) throw new CommandFailure({ error: 'SplitOutsideLayer', layer: id, at_t: atTUs })

  // Spanning siblings: members whose interval strictly contains atTUs (sorted order).
  // linkSiblingsExcluding returns SORTED members — id-allocation order matches Rust OrdSet.
  const spanning: Uuid[] = escapeLink ? [] : linkSiblingsExcluding(c, id).filter((s) => {
    const sl = locateLayerIn(c, s); if (!sl) return false
    return sl.layer.t_start_us < atTUs && atTUs < sl.layer.t_end_us
  })
  if (!escapeLink) checkLinkLock(c, id, [id, ...spanning])

  const link = c.links.find((g) => g.members.includes(id))

  // Split target FIRST (id-allocation order: the target's fresh half id comes first).
  const halvesOf = new Map<Uuid, SplitHalves>([[id, splitSingleLayer(p, idGen, id, atTUs, keep, cut)]])

  // Allocate all layer halves before allocating the new link.
  for (const sid of spanning) halvesOf.set(sid, splitSingleLayer(p, idGen, sid, atTUs, keep, cut))
  // Link override keeps the original membership and leaves the fresh half free;
  // unsplit siblings must not bridge the cut back to that half.
  if (link && !escapeLink && linkMode === 'whole') {
    for (const halves of halvesOf.values()) link.members.push(keep === 'left' ? halves.right : halves.left)
    link.members.sort()
  } else if (link && !escapeLink) {
    const left: Uuid[] = []
    const right: Uuid[] = []
    for (const member of link.members) {
      const halves = halvesOf.get(member)
      if (halves !== undefined) {
        left.push(halves.left)
        right.push(halves.right)
      } else {
        const loc = locateLayerIn(c, member)
        if (loc) (loc.layer.t_start_us >= atTUs ? right : left).push(member)
      }
    }
    const [kept, fresh] = keep === 'left' ? [left, right] : [right, left]
    if (kept.length >= 2) link.members = kept.sort()
    else c.links.splice(c.links.indexOf(link), 1)
    if (fresh.length >= 2) c.links.push({ id: idGen(), members: fresh.sort() })
  }

  return [...halvesOf.values()]
}

/** User-authored batch: validate every cut before splitting; snap, sort and
 *  deduplicate so unsorted/repeated input never cuts the same segment twice.
 *  Unlike detector-derived cuts, invalid endpoints are errors, not skipped. */
export function applySplitLayerBatch(p: Project, idGen: IdGen, id: Uuid, rawCuts: number[], escapeLink: boolean): { layer_ids: Uuid[]; at_t_us: number[] } {
  const { comp, layer } = requireLayer(p, id)
  const grid = frameGrid(comp.fps)
  const cuts = [...new Set(rawCuts.map((at) => snapOnGrid(at, grid)))].sort((a, b) => a - b)
  for (const at of cuts) {
    if (at <= layer.t_start_us || at >= layer.t_end_us)
      throw new CommandFailure({ error: 'SplitOutsideLayer', layer: id, at_t: at })
  }
  const ids: Uuid[] = []
  let currentId = id
  for (const at of cuts) {
    const { left, right } = applySplitLayer(p, idGen, currentId, at, escapeLink)
    ids.push(left)
    currentId = right
  }
  ids.push(currentId)
  return { layer_ids: ids, at_t_us: cuts }
}

/** Validate the set of segments a multi-split should delete in its own commit,
 *  against the `cuts + 1` segments that split will produce. Indices are 0-based
 *  in timeline order and counted BEFORE any `drop_short_us` pruning, so a caller
 *  can name them off the cut list alone instead of predicting which segments the
 *  length filter is about to take.
 *
 *  Naming EVERY segment is refused: erasing the whole clip is `delete_layers`,
 *  and an apply that answered "keep nothing" by deleting what it was applied to
 *  would be a destructive reading of a request that never said delete.
 *
 *  A result rather than a throw, because the two callers refuse in different
 *  shapes — the dispatch returns a `CommandError`, the hybrid channel throws a
 *  JSON string — and the same rule written out at both would be free to drift. */
export function parseDiscardSegments(
  raw: unknown,
  segmentCount: number,
): { ok: true; value: number[] } | { ok: false; detail: string } {
  if (!Array.isArray(raw))
    return { ok: false, detail: `discard_segments must be an array of segment indices, got ${typeof raw}` }
  const seen = new Set<number>()
  for (let i = 0; i < raw.length; i++) {
    const v: unknown = raw[i]
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0)
      return { ok: false, detail: `discard_segments[${i}] is ${String(v)} — every entry must be a non-negative integer` }
    if (v >= segmentCount)
      return { ok: false, detail: `discard_segments[${i}] (${v}) is out of range — the split produces ${segmentCount} segment(s), numbered 0..${segmentCount - 1}` }
    if (seen.has(v))
      return { ok: false, detail: `discard_segments[${i}] (${v}) is named twice` }
    seen.add(v)
  }
  if (seen.size === segmentCount)
    return { ok: false, detail: `discard_segments names all ${segmentCount} segment(s) — discarding every segment is a delete, not an apply` }
  return { ok: true, value: [...seen] }
}
