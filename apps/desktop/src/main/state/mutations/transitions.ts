import { sourceIn, sourceOut, writeSourceWindow, layerRate, layerRateNumber } from '../../../renderer/layerTiming'
import { addTime, multiplyTime, exactTime, approximateTime } from '../../../renderer/timeMapping'
import type { Composition, Layer, Project, Transition, Uuid } from '../model'
import type { IdGen } from '../ids'
import { CommandFailure } from '../errors'
import { frameIndexFloor, frameIndexRound, layerOverlapClass, timeUsAtFrame, travelBy, travelOnGrid, type Travel } from '../snap'
import { layerEditLock } from '../../../shared/layerLocks'
import { applyDurationAutofit, checkLayerEditable, hasSourceWindow, locateLayerIn, pickFreeOverlayTrack, requireLayer, sourceDurationUs } from './helpers'
import { applyAddTrack } from './add'
import { carriedCrossfadeRoomFrames, roomForWindowUs, tailRoomFrames, windowRoomFrames, type FrameOf } from '../../../shared/transitionRoom'
import { applyDeleteLayer } from './delete'
import { applySweep } from './ripple'
import { checkLinkLock, linkedAudioPartner, linkSiblingsExcluding, indexLinks } from './links'

// ── Geometry vocabulary (ADR 0048 — extended_us provenance and inverse-op routing) ──
// A = from_layer (outgoing), B = to_layer (incoming); the window is
// [B.t_start_us, A.t_end_us]; d = duration_us = A.end − B.start (validate's
// overlap === duration equality); e = extended_us with 0 ≤ e ≤ d STORED (an
// explicit update may TARGET e′ < 0 — the deliberate tail trim past S — but
// what lands is clamped back to 0 because the trim moves S itself); and
// S = A.end − e is A's SACRED end — the exit frame the user cut, always a
// canonical frame boundary. Endpoint moves are computed in FRAME INDICES
// between canonical boundaries (never bare rate-derived µs — see
// wholeFrameDurationUs for why fractional rates forbid that) and only the
// resulting canonical-boundary distances are applied as µs deltas.
//
// A transition's participants share a track, so they share a composition: every
// helper below takes that composition, located once from a participant.

/** Extend t_end_us (and src_out_us for kinds with a source window) by deltaUs.
 *  Used by the transition mutations to borrow outgoing-tail handle material —
 *  the only writes that grow `extended_us`.
 *
 *  Raw µs, deliberately: the caller derives the delta as the distance between
 *  two canonical frame boundaries, so adding it keeps a canonical `t_end_us`
 *  canonical. A rate-derived "n frames in µs" would not. */
export function extendLayerTEnd(layer: Layer, deltaUs: number): void {
  if (hasSourceWindow(layer.params) || layer.params.kind === 'Motif' || layer.params.kind === 'ImageOverlay')
    writeSourceWindow(layer.params, sourceIn(layer.params), addTime(sourceOut(layer), multiplyTime(exactTime(deltaUs), layerRate(layer.params))));
  layer.t_end_us += deltaUs
}

/** Inverse of extendLayerTEnd; saturates at 0. Used by the transition mutations
 *  to return borrowed handle material (never more than `extended_us`, so a
 *  pre-positioned overlap's real content is never trimmed). */
export function shrinkLayerTEnd(layer: Layer, deltaUs: number): void {
  const pa = layer.params;
  const out = addTime(sourceOut(layer), multiplyTime(exactTime(-deltaUs), layerRate(pa)));
  if (hasSourceWindow(pa) || pa.kind === 'Motif' || pa.kind === 'ImageOverlay')
    writeSourceWindow(pa, sourceIn(pa), out.num < 0 ? exactTime(0) : out);
  layer.t_end_us = Math.max(0, layer.t_end_us - deltaUs)
}

/** Plans the return of `borrowedUs` of borrowed tail to `layer`: checks now,
 *  writes when the returned function runs. A layer made of nothing but borrowed
 *  material has nothing left once it is returned, so it is deleted as
 *  `delete_layers` deletes it: its link dissolves, its track may be pruned,
 *  and commit's reconcile takes the markers and transitions that named it. A
 *  lock on it refuses here, before any write (ADR 0048). */
function planBorrowReturn(p: Project, layer: Layer, borrowedUs: number): () => void {
  if (layer.t_end_us - borrowedUs > layer.t_start_us) return () => shrinkLayerTEnd(layer, borrowedUs)
  checkLayerEditable(p, layer.id)
  return () => { applyDeleteLayer(p, layer.id) }
}

/** Tail handle: source content remaining past src_out_us, in µs — media past
 *  the clip's out point, or a Group's composition past its window. Free-duration
 *  kinds (Image/Text/Motif/Color) are unlimited. A null/undefined (or missing-
 *  media) duration means unknowable → unlimited too, mirroring how the
 *  SrcRangeExceedsMedia validation only fires when duration is non-null. */
function tailHandleUs(p: Project, layer: Layer): number {
  const pa = layer.params
  if (!hasSourceWindow(pa)) return Infinity
  const dur = sourceDurationUs(p, pa)
  if (dur === null) return Infinity
  return Math.max((dur - approximateTime(sourceOut(layer))) / layerRateNumber(pa), 0)
}

/** A requested span as a whole number of composition frames. FAILS a request
 *  under half a frame (precise, pre-id-mint) rather than collapsing to a
 *  zero-length transition. */
function requestedFrames(c: Composition, requestedUs: number, field: string): number {
  const { num, den } = c.fps
  // A span and an absolute time share the same index arithmetic, so the round
  // INDEX policy doubles as "how many frames long is this".
  const frames = frameIndexRound(requestedUs, num, den)
  if (frames < 1)
    throw new CommandFailure({ error: 'InvalidArgument', field,
      detail: `${requestedUs}µs is under half a frame at ${num}/${den} fps; a transition spans at least 1 composition frame` })
  return frames
}

/** A transition duration rounded to a whole number of composition frames, in µs,
 *  measured FROM `cutUs` (the incoming layer's head, where the overlap starts).
 *
 *  Anchored at the cut rather than derived from the rate alone because at
 *  fractional rates `canonical(k) + canonical(n) != canonical(k + n)` — at
 *  30000/1001 they differ by up to 1 µs — so a bare "n frames in µs" would push
 *  the outgoing layer's `t_end_us` off the grid or break validate's
 *  `overlap === duration_us`; both cannot hold. The distance between two
 *  canonical boundaries satisfies both at once. */
function wholeFrameDurationUs(c: Composition, cutUs: number, requestedUs: number): number {
  const { num, den } = c.fps
  const frames = requestedFrames(c, requestedUs, 'duration_us')
  return timeUsAtFrame(frameIndexRound(cutUs, num, den) + frames, num, den) - cutUs
}

/** The composition's frame index of a µs instant, for the shared room rules
 *  (shared/transitionRoom.ts). */
function frameOf(c: Composition): FrameOf {
  const { num, den } = c.fps
  return (tUs) => frameIndexRound(tUs, num, den)
}

/** TrackLocked for a transition op's home lane, by index, then LayerLocked for
 *  a locked participant. Transitions are the one mutation family whose subject
 *  (the transition record) is not a layer, so the move/trim/split lock
 *  convention lands here as a whole-command gate: add/update/remove all
 *  retime, borrow, or re-authorize rendering on the participants' shared lane,
 *  and a kind-only patch is no exception — locked means untouchable, not
 *  merely un-retimable. Commit refuses any change to a locked layer's
 *  transitions (assertLockedLayersUnchanged); this gate refuses the same before
 *  any write or id. Run members on OTHER lanes keep their own gate
 *  (incomingRun). */
function checkTransitionLocks(c: Composition, trackIdx: number, participants: readonly Layer[]): void {
  if (c.tracks[trackIdx].locked)
    throw new CommandFailure({ error: 'TrackLocked', track: c.tracks[trackIdx].id })
  for (const l of participants) if (l.locked) throw new CommandFailure({ error: 'LayerLocked', layer: l.id })
}

/** The pair's class gate (ADR 0177): two visual layers take any kind, two
 *  Audio layers take Crossfade only, a mixed pair nothing. True for an audio
 *  pair. Precise and pre-id-mint; validate's TransitionUnsupportedLayerKind
 *  rule is the backstop no path can bypass. */
function checkPairClass(from: Layer, to: Layer, kind: Transition['kind']): boolean {
  const fromAudio = from.params.kind === 'Audio'
  const toAudio = to.params.kind === 'Audio'
  if (fromAudio !== toAudio) {
    const audio = fromAudio ? from : to
    throw new CommandFailure({ error: 'TransitionUnsupportedLayerKind', layer: audio.id, kind: 'Audio' })
  }
  if (fromAudio) checkAudioKind(from, kind)
  return fromAudio
}

function checkAudioKind(from: Layer, kind: Transition['kind']): void {
  if (kind.kind !== 'Crossfade')
    throw new CommandFailure({ error: 'TransitionUnsupportedLayerKind', layer: from.id, kind: 'Audio' })
}

/** An audio transition never moves picture (ADR 0177): refuses when the
 *  incoming layer's move carries a visual layer. */
function refuseMovingPicture(c: Composition, moveSet: readonly Uuid[]): void {
  for (const id of moveSet) {
    const layer = locateLayerIn(c, id)?.layer
    if (layer && layer.params.kind !== 'Audio')
      throw new CommandFailure({ error: 'AudioTransitionMovesPicture', layer: id })
  }
}

/** Where each member of `memberIds` lands under `travel` — the shared
 *  arithmetic (`renderer/grid.ts`), fed from this composition. Both the write
 *  and the pre-check that guards it read this one map, so they cannot round
 *  apart. An unlocatable member simply has no entry. */
function shiftedSpans(c: Composition, memberIds: readonly Uuid[], travel: Travel): Map<Uuid, { tStartUs: number; tEndUs: number }> {
  return travelOnGrid(
    memberIds.flatMap((id) => {
      const loc = locateLayerIn(c, id)
      return loc ? [{ id, tStartUs: loc.layer.t_start_us, tEndUs: loc.layer.t_end_us }] : []
    }),
    travel, c.fps,
  )
}

/** Write a run's landings (shiftedSpans): each member keeps its track, and a
 *  transition between two members takes the overlap it lands with, since at a
 *  fractional rate the same frame count spans a different µs length elsewhere
 *  (applySweep). */
function sweepRun(c: Composition, landings: ReadonlyMap<Uuid, { tStartUs: number; tEndUs: number }>): void {
  applySweep(c, [...landings].map(([id, landed]) => ({ layer: id, track: locateLayerIn(c, id)!.track.id, t_start_us: landed.tStartUs, t_end_us: landed.tEndUs })))
}

/** A run member and what joined it: `by` is the member it was reached from
 *  (null for the incoming layer), `link` the link they share, or null when
 *  `by` plays a transition into it. */
interface RunMember { id: Uuid; by: Uuid | null; link: Uuid | null }

/** The run's members, the incoming layer `toLayer` first: every member's link
 *  siblings join and so does the layer each member plays a transition into,
 *  until nothing new joins (ADR 0048). Downstream only: a transition into a
 *  member never joins its outgoing layer. Derived per edit from `links` and
 *  `transitions`; nothing stores it. */
function runMembers(c: Composition, toLayer: Uuid): Map<Uuid, RunMember> {
  const linkOf = indexLinks(c.links)
  const joined = new Map<Uuid, RunMember>([[toLayer, { id: toLayer, by: null, link: null }]])
  const queue = [toLayer]
  const join = (id: Uuid, by: Uuid, link: Uuid | null) => {
    if (joined.has(id)) return
    joined.set(id, { id, by, link })
    queue.push(id)
  }
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]
    for (const sibling of linkSiblingsExcluding(c, id)) join(sibling, id, linkOf.get(id)!)
    for (const t of c.transitions) if (t.from_layer === id) join(t.to_layer, id, null)
  }
  return joined
}

/** The run: what a move of the incoming layer `toLayer` carries when a
 *  transition edit moves it in time (runMembers), the incoming layer first.
 *
 *  Refuses before any write, so a plain-object caller sees a clean refusal
 *  too: a run reaching the edit's own outgoing layer could never keep the
 *  overlap (TransitionParticipantsShareLink, naming `edit` for a resize or a
 *  removal, since only an add can take the extend placement instead); then a
 *  lock on any member past the incoming layer, whose own lock the edit's gate
 *  has refused (checkTransitionLocks): a member joined by a link answering as
 *  that link's (checkLinkLock) and one joined by a transition as its own. */
function incomingRun(c: Composition, toLayer: Uuid, outgoing: Uuid, edit?: 'update' | 'remove'): Uuid[] {
  const joined = runMembers(c, toLayer)
  const reached = joined.get(outgoing)
  if (reached) {
    // Named by the link that pulled it in: a transition's incoming layer
    // starts no earlier than its outgoing one, and the outgoing layer starts
    // before the incoming one, so transitions alone never lead back to it.
    let m = reached
    while (m.link === null && m.by !== null) m = joined.get(m.by)!
    throw new CommandFailure({ error: 'TransitionParticipantsShareLink', from: m.id, to: m.by ?? toLayer, ...(edit && { edit }) })
  }
  for (const m of joined.values()) {
    if (m.by === null) continue
    if (m.link !== null) checkLinkLock(c, m.by, [m.id])
    else {
      const loc = locateLayerIn(c, m.id)!
      const lock = layerEditLock(loc.layer, loc.track)
      if (lock === 'track') throw new CommandFailure({ error: 'TrackLocked', track: loc.track.id })
      if (lock === 'layer') throw new CommandFailure({ error: 'LayerLocked', layer: m.id })
    }
  }
  return [...joined.keys()]
}

/** A transition into a run member from a layer outside the run: the member
 *  moves and its partner stays, so the overlap changes and the transition no
 *  longer matches it, whether the member still overlaps its partner or lands
 *  clear of it. Refused as the transition reconcile would drop
 *  (TransitionDurationMismatch, naming it), before any write. `settled` names
 *  the transitions the edit itself sets on the landing: an update's or a
 *  removal's own, and the linked audio transition that follows a visual edit,
 *  an add's included. */
function refuseBrokenIncoming(c: Composition, run: ReadonlySet<Uuid>, landings: ReadonlyMap<Uuid, { tStartUs: number; tEndUs: number }>, settled: ReadonlySet<Uuid> = new Set()): void {
  for (const t of c.transitions) {
    if (!run.has(t.to_layer) || run.has(t.from_layer) || settled.has(t.id)) continue
    const from = locateLayerIn(c, t.from_layer)?.layer
    const landed = landings.get(t.to_layer)
    if (!from || !landed) continue
    const overlap = Math.max(Math.min(from.t_end_us, landed.tEndUs) - Math.max(from.t_start_us, landed.tStartUs), 0)
    throw new CommandFailure({ error: 'ValidationFailed', detail: { rule: 'TransitionDurationMismatch', transition: t.id, duration: t.duration_us, overlap } })
  }
}

/** A run member that plays a transition keeps its lane, since a transition's
 *  layers share one, so where it lands must be clear of every layer outside
 *  the run in its overlap class. `authorized` names the one outside layer a
 *  member may land over, because a transition of the edit covers that overlap:
 *  the incoming layer over the outgoing one, a crossing audio partner over its
 *  outgoing partner, the incoming layer of a carried linked audio transition
 *  over its outgoing one. Refuses as commit's validate would (LayerOverlap),
 *  before any write. */
function refuseRunCollisions(c: Composition, staying: readonly Uuid[], run: ReadonlySet<Uuid>, landings: ReadonlyMap<Uuid, { tStartUs: number; tEndUs: number }>, authorized: ReadonlyMap<Uuid, Uuid>): void {
  for (const id of staying) {
    const loc = locateLayerIn(c, id)
    const landed = landings.get(id)
    if (!loc || !landed) continue
    const cls = layerOverlapClass(loc.layer.params)
    for (const other of loc.track.layers) {
      if (run.has(other.id) || other.id === authorized.get(id) || layerOverlapClass(other.params) !== cls) continue
      if (other.t_start_us < landed.tEndUs && landed.tStartUs < other.t_end_us)
        throw new CommandFailure({ error: 'ValidationFailed', detail: { rule: 'LayerOverlap', track: loc.track.id,
          a: other.id, a_start: other.t_start_us, a_end: other.t_end_us, b: id, b_start: landed.tStartUs, b_end: landed.tEndUs } })
    }
  }
}

/** One sibling relocation performed by an overlap-placement add: `layer` left
 *  `from_track` for `to_track` because its shifted span collided with a
 *  non-moving layer; `spawned` marks a lane minted for the landing. Primitive
 *  fields only — the actor arm carries these OUT of the immer recipe (a draft
 *  reference would be revoked) and into LogBus rows. */
export interface TransitionBounce { layer: Uuid; from_track: Uuid; to_track: Uuid; spawned: boolean }

/** Bounce pass for an overlap add's moved run members that play no
 *  transition (no free lane, so make one: docs/features.md#track-placement).
 *  Runs AFTER the shift: a member whose lane now holds a NON-moving layer of
 *  its own overlap class (audio vs visual — the lane law) over its span moves
 *  to the first free overlay lane, spawning one when none exists. Members of
 *  the run never collide with each other (same delta, same relative order), so
 *  only non-movers are scanned. One member at a time against CURRENT state, so
 *  an earlier bounce's landing blocks a later one from claiming the same lane.
 *  `staying` never bounces: the members that play a transition, whose landings
 *  refuseRunCollisions has cleared. No pruneEmptiedTrack: the blocking layer
 *  that caused the bounce stays on the vacated lane, so a bounce can never
 *  empty it. */
function bounceCollidingSiblings(p: Project, c: Composition, idGen: IdGen, memberIds: readonly Uuid[], staying: readonly Uuid[], out: TransitionBounce[]): void {
  const moving = new Set(memberIds)
  for (const id of memberIds) {
    if (staying.includes(id)) continue
    const loc = locateLayerIn(c, id)
    if (!loc) continue
    const track = loc.track
    const l = loc.layer
    const cls = l.params.kind === 'Audio' ? 'audio' : 'visual'
    const collides = track.layers.some((other) =>
      !moving.has(other.id) && (other.params.kind === 'Audio' ? 'audio' : 'visual') === cls
      && other.t_start_us < l.t_end_us && l.t_start_us < other.t_end_us)
    if (!collides) continue
    const free = pickFreeOverlayTrack(c, l.t_start_us, l.t_end_us)
    // A track id minted for the landing is acceptable pre-transition-id use —
    // the same discipline as applyMoveLayersToNewTrack's lane mint.
    const destId = free ?? applyAddTrack(p, idGen, null, undefined, c.id)
    const dest = c.tracks.find((t) => t.id === destId)!
    track.layers.splice(track.layers.findIndex((x) => x.id === id), 1)
    const at = dest.layers.findIndex((x) => x.t_start_us > l.t_start_us)
    dest.layers.splice(at < 0 ? dest.layers.length : at, 0, l)
    out.push({ layer: id, from_track: track.id, to_track: destId, spawned: free === null })
  }
}

/** A transition with the composition that holds it, or TransitionNotFound. */
function requireTransition(p: Project, id: Uuid): { comp: Composition; transition: Transition; index: number } {
  for (const c of Object.values(p.compositions)) {
    const index = c.transitions.findIndex((t) => t.id === id)
    if (index >= 0) return { comp: c, transition: c.transitions[index], index }
  }
  throw new CommandFailure({ error: 'TransitionNotFound', transition: id })
}

/** The outgoing and incoming audio partners of a visual cut (ADR 0177), when
 *  they cross with it: each visual participant has one (`linkedAudioPartner`),
 *  both sit on one lane, they abut exactly at the visual cut, and neither
 *  already plays that side of another transition. Null otherwise — the
 *  partners then follow the incoming layer as plain link siblings. */
function crossingAudioPartners(c: Composition, from: Layer, to: Layer): { from: Layer; to: Layer } | null {
  const a = linkedAudioPartner(c, from)
  const b = linkedAudioPartner(c, to)
  if (!a || !b || a.id === b.id) return null
  if (locateLayerIn(c, a.id)?.track !== locateLayerIn(c, b.id)?.track) return null
  if (a.t_end_us !== from.t_end_us || b.t_start_us !== a.t_end_us) return null
  if (c.transitions.some((t) => t.from_layer === a.id || t.to_layer === b.id)) return null
  return { from: a, to: b }
}

/** Whether the incoming audio partner, landing at `landed` with the visual move
 *  set, can cross its outgoing partner: the overlap fits both layers and touches
 *  no other Audio layer on their lane. A partner that cannot bounces instead. */
function partnersCanCross(c: Composition, partners: { from: Layer; to: Layer }, moving: ReadonlySet<Uuid>, landed: { tStartUs: number; tEndUs: number } | undefined, durUs: number): boolean {
  if (!landed) return false
  if (durUs > partners.from.t_end_us - partners.from.t_start_us || durUs > landed.tEndUs - landed.tStartUs) return false
  const track = locateLayerIn(c, partners.to.id)!.track
  return !track.layers.some((o) => o.id !== partners.from.id && !moving.has(o.id) && o.params.kind === 'Audio'
    && o.t_start_us < landed.tEndUs && landed.tStartUs < o.t_end_us)
}

/** The audio transition between the audio partners of a visual transition, or
 *  of the two layers an add is about to join, if any. Derived from links at
 *  edit time; nothing stores the pairing (ADR 0177). */
function linkedAudioTransition(c: Composition, visual: Pick<Transition, 'from_layer' | 'to_layer'>): Transition | null {
  const from = locateLayerIn(c, visual.from_layer)?.layer
  const to = locateLayerIn(c, visual.to_layer)?.layer
  if (!from || !to) return null
  const a = linkedAudioPartner(c, from)
  const b = linkedAudioPartner(c, to)
  if (!a || !b) return null
  return c.transitions.find((t) => t.from_layer === a.id && t.to_layer === b.id) ?? null
}

/** A picture edit carries the linked audio transition at its cut: the
 *  incoming audio moves with the incoming picture clip to `landed` (it stays
 *  where it is without one) and the outgoing audio's end moves `endFrames`
 *  with the outgoing picture clip's (audioCarryFrames; an add moves it none),
 *  so the crossfade grows by both. Refuses before any write or id
 *  (TransitionDurationOutOfRange, naming it with the duration it would need,
 *  and `requestedUs`, the picture window the edit was asked for) when that
 *  runs past the room either audio layer has beside the window it plays on its
 *  other edge (carriedCrossfadeRoomFrames, the bound the timeline's cut gate
 *  and transition chips read too). */
function refuseCarriedAudioPastRoom(c: Composition, audio: Transition, requestedUs: number, landed: { tStartUs: number } | undefined, endFrames = 0): void {
  const from = locateLayerIn(c, audio.from_layer)?.layer
  const to = locateLayerIn(c, audio.to_layer)?.layer
  if (!from || !to) return
  const f = frameOf(c)
  const startUs = landed?.tStartUs ?? to.t_start_us
  if (f(to.t_start_us) - f(startUs) > carriedCrossfadeRoomFrames(c.transitions, { from, to }, f, endFrames)) {
    const endUs = timeUsAtFrame(f(from.t_end_us) + endFrames, c.fps.num, c.fps.den)
    throw new CommandFailure({ error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: audio.id, duration: endUs - startUs, requested: requestedUs } })
  }
}

/** The whole frames a visual edit moves its linked audio transition's
 *  outgoing end by (planAudioCarry says how `borrowFrames` and `trimFrames`
 *  combine). */
function audioCarryFrames(c: Composition, audio: Transition, borrowFrames: number, trimFrames: number): number {
  const from = locateLayerIn(c, audio.from_layer)?.layer
  if (!from) return 0
  const { num, den } = c.fps
  const heldFrames = frameIndexRound(from.t_end_us, num, den) - frameIndexRound(from.t_end_us - audio.extended_us, num, den)
  return Math.max(borrowFrames, -heldFrames) + trimFrames
}

/** Moves a linked audio transition's outgoing end by `endFrames` whole frames,
 *  the count the visual outgoing end moves; the incoming audio partner moves on
 *  its own, as the visual incoming layer's link sibling. Checks link lock and
 *  tail handle now, before any write, and returns the write. Counted in frames,
 *  not the visual's µs delta: at fractional rates the same frame count is a
 *  different µs distance at the partner's end.
 *
 *  `borrowFrames` is the change of the visual borrow, `trimFrames` (≤ 0) the
 *  deliberate tail trim past the visual sacred end (a negative `extended_us`).
 *  A returned borrow gives back at most the audio's own: once the audio
 *  transition was shortened on its own, the visual one returns more than the
 *  audio still holds, and the rest would cut sound before the audio cut. A
 *  remove passes -Infinity: the audio returns all it borrows. A trim moves
 *  both sacred ends by the same frames. A returned borrow goes through
 *  planBorrowReturn, so an audio clip holding nothing else goes with it. */
function planAudioCarry(p: Project, c: Composition, visualFrom: Uuid, audio: Transition, borrowFrames: number, trimFrames = 0): (() => void) | null {
  const from = locateLayerIn(c, audio.from_layer)?.layer
  if (!from) return null
  const { num, den } = c.fps
  const endFrame = frameIndexRound(from.t_end_us, num, den)
  const frames = audioCarryFrames(c, audio, borrowFrames, trimFrames)
  if (frames === 0) return null
  const deltaUs = timeUsAtFrame(endFrame + frames, num, den) - from.t_end_us
  checkLinkLock(c, visualFrom, [from.id])
  if (frames > 0) {
    // Counted by tailRoomFrames, the bound the transition bar's right edge reads too.
    const available = tailHandleUs(p, from)
    if (frames > tailRoomFrames(from.t_end_us, available, frameOf(c), (tUs) => frameIndexFloor(tUs, num, den)))
      throw new CommandFailure({ error: 'TransitionInsufficientHandle', layer: from.id, available_us: available })
  }
  const returnBorrow = deltaUs < 0 && trimFrames === 0 ? planBorrowReturn(p, from, -deltaUs) : null
  return () => {
    if (returnBorrow) returnBorrow()
    else if (deltaUs > 0) extendLayerTEnd(from, deltaUs)
    else shrinkLayerTEnd(from, -deltaUs)
    audio.extended_us = Math.max(0, audio.extended_us + deltaUs)
  }
}

/** Re-derives a carried audio transition from the overlap its layers landed
 *  with, or removes it when none is left: a participant the carry deleted
 *  (planBorrowReturn) leaves none (ADR 0177). */
function settleAudioTransition(c: Composition, audio: Transition): void {
  const from = locateLayerIn(c, audio.from_layer)?.layer
  const to = locateLayerIn(c, audio.to_layer)?.layer
  const overlap = from && to ? Math.min(from.t_end_us, to.t_end_us) - Math.max(from.t_start_us, to.t_start_us) : 0
  if (overlap > 0) {
    audio.duration_us = overlap
    audio.extended_us = Math.min(audio.extended_us, overlap)
  } else c.transitions.splice(c.transitions.indexOf(audio), 1)
}

/** add_transition. Both layers must live on the SAME track. Cases:
 *
 *  - exact-adjacent cut, `placement: 'overlap'` (the default): the incoming
 *    layer moves LEFT by the frame-rounded duration with its run, everything
 *    its links and outgoing transitions join to it (incomingRun) — both
 *    participants play exactly their trimmed ranges; `extended_us = 0`. A
 *    member that plays a transition keeps its lane and refuses a landing on
 *    another layer (refuseRunCollisions); the others bounce lanes
 *    (bounceCollidingSiblings). Layers outside the run stay, and the vacated
 *    span stays a gap (no implicit ripple — closing a span is the explicit
 *    ripple delete's job, docs/features.md#ripple-delete).
 *  - exact-adjacent cut, `placement: 'extend'`: the explicit tail borrow —
 *    pre-checked
 *    against the outgoing tail handle, positions untouched;
 *    `extended_us = duration`.
 *  - pre-overlapped by exactly duration: classifies as overlap under BOTH
 *    placements — nothing moves, `extended_us = 0`.
 *  - anything else: TransitionLayersNotAdjacent.
 *
 *  Two Audio layers take the same cases with Crossfade only, and an overlap
 *  placement whose run carries picture is refused
 *  (AudioTransitionMovesPicture). At an adjacent visual cut, `audio: 'linked'`
 *  also adds an audio transition between the participants' crossing audio
 *  partners (crossingAudioPartners), same duration and borrow, in the same
 *  commit; the incoming partner then stays on its lane (ADR 0177). When those
 *  partners already play an audio transition, an overlap placement carries it
 *  under either `audio` value: its incoming layer moves with the run and keeps
 *  its lane, and its duration settles on the overlap it lands with.
 *
 *  Every refusal is pre-id-mint (LayerNotFound / TrackLocked / LayerLocked
 *  for a participant / TransitionUnsupportedLayerKind /
 *  TransitionInsufficientHandle / TransitionLayersNotAdjacent /
 *  TransitionDurationOutOfRange, a window that would run past a participant
 *  or into the window it already plays on its other edge
 *  (shared/transitionRoom.ts), or a carried audio transition that would grow
 *  past that room on either of its layers / the overlap branch's
 *  TransitionParticipantsShareLink, lock refusals on any run member,
 *  AudioTransitionMovesPicture, NegativeLayerStart, TransitionDurationMismatch
 *  for any other transition into the run from outside it, and LayerOverlap
 *  burn no id); the transition ids are minted after them all but BEFORE commit's
 *  validate — a downstream ValidationFailed burns them (the keystone landmine).
 *  A bounce-spawned track id is minted before the transition id by design. */
export function applyAddTransition(
  p: Project, idGen: IdGen, fromLayer: Uuid, toLayer: Uuid, durationUs: number,
  kind: Transition['kind'], placement: 'overlap' | 'extend' = 'overlap', audio: 'linked' | 'none' = 'linked',
): { id: Uuid; bounces: TransitionBounce[] } {
  const from = requireLayer(p, fromLayer)
  const c = from.comp
  const trackIdx = from.trackIndex
  const toIdx = from.track.layers.findIndex((l) => l.id === toLayer)
  if (toIdx < 0) throw new CommandFailure({ error: 'LayerNotFound', layer: toLayer })
  const fromLayerObj = from.layer
  const toLayerObj = from.track.layers[toIdx]
  // Same-track invariant ⇒ ONE lane check covers both participants: every
  // branch below retimes or borrows content on this lane (even the
  // pre-overlapped one authorizes new rendering over it), and a locked lane is
  // untouchable by any mutation (the move/trim/split convention).
  checkTransitionLocks(c, trackIdx, [fromLayerObj, toLayerObj])
  const audioPair = checkPairClass(fromLayerObj, toLayerObj, kind)

  const fromEnd = fromLayerObj.t_end_us
  const toStart = toLayerObj.t_start_us
  const curOverlap = Math.max(fromEnd - toStart, 0)
  const bounces: TransitionBounce[] = []
  let partners = !audioPair && audio === 'linked' && fromEnd === toStart
    ? crossingAudioPartners(c, fromLayerObj, toLayerObj) : null
  let durUs: number
  let extendedUs: number
  if (curOverlap === 0 && fromEnd === toStart) {
    if (placement === 'extend') {
      durUs = wholeFrameDurationUs(c, toStart, durationUs)
      const available = tailHandleUs(p, fromLayerObj)
      if (available < durUs)
        throw new CommandFailure({ error: 'TransitionInsufficientHandle', layer: fromLayer, available_us: available })
      // The borrowed tail grows over B, so it must stop where B's own outgoing
      // window starts (and at B's end when it has none).
      if (durUs > roomForWindowUs(c.transitions, toLayerObj, 'out'))
        throw new CommandFailure({ error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: null, duration: durUs } })
      if (partners) {
        // The partner ends on the same canonical cut, so the same µs lands its
        // end on the same frame.
        const audioAvailable = tailHandleUs(p, partners.from)
        if (audioAvailable < durUs)
          throw new CommandFailure({ error: 'TransitionInsufficientHandle', layer: partners.from.id, available_us: audioAvailable })
        if (durUs > roomForWindowUs(c.transitions, partners.to, 'out'))
          throw new CommandFailure({ error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: null, duration: durUs } })
        // The new crossfade plays into the incoming partner too, and commit
        // refuses any change to a locked layer's transitions.
        checkLinkLock(c, fromLayer, [partners.from.id])
        checkLinkLock(c, toLayer, [partners.to.id])
        extendLayerTEnd(partners.from, durUs)
      }
      extendLayerTEnd(fromLayerObj, durUs)
      extendedUs = durUs // the whole overlap is borrowed tail
    } else {
      // The window is [B.start′, C] with the cut C = A.end already canonical, so
      // the duration is measured BACKWARD from the cut: B.start′ is the canonical
      // boundary `frames` below it and d is that distance. Same fractional-rate
      // why as wholeFrameDurationUs, mirrored — at 1001-denominator rates a bare
      // "n frames in µs" differs from the boundary distance by up to 1 µs, which
      // would put B.start′ off the grid or break validate's overlap === duration.
      const { num, den } = c.fps
      const frames = requestedFrames(c, durationUs, 'duration_us')
      const cutFrame = frameIndexRound(fromEnd, num, den)
      const newStartUs = timeUsAtFrame(cutFrame - frames, num, den)
      durUs = fromEnd - newStartUs
      // Each participant gives what the window on its other edge leaves
      // (windowRoomFrames; NO tail-handle check — no source material is
      // touched). Past A's share B would cross A's predecessor; past B's, the
      // layer B's outgoing window fades into would land inside A. This bound
      // also keeps B.start′ ≥ A.start ≥ 0, so B itself can never cross t = 0
      // below. `transition: null` — refused before any id exists.
      if (frames > windowRoomFrames(c.transitions, fromLayerObj, toLayerObj, cutFrame, frameOf(c)))
        throw new CommandFailure({ error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: null, duration: durUs } })
      // A run reaching A would drag it along and the overlap never opens:
      // refused inside, never a silent extend fallback; lock refusals too.
      const run = incomingRun(c, toLayer, fromLayer)
      if (audioPair) refuseMovingPicture(c, run)
      const travel = travelBy(toStart, -durUs)
      // Zero-cross pre-check over the whole run, read off the landings the
      // move will write: B cannot cross (see maxDur), but an earlier-starting
      // link sibling can. Pre-mint and pre-mutation, like every refusal here.
      const landings = shiftedSpans(c, run, travel)
      for (const [id, { tStartUs }] of landings)
        if (tStartUs < 0)
          throw new CommandFailure({ error: 'ValidationFailed', detail: { rule: 'NegativeLayerStart', layer: id, t_start: tStartUs } })
      // The sound already crossfading at this cut is carried whatever `audio`
      // says: its incoming layer moves with the incoming picture either way.
      const carried = audioPair ? null : linkedAudioTransition(c, { from_layer: fromLayer, to_layer: toLayer })
      const members = new Set(run)
      refuseBrokenIncoming(c, members, landings, new Set(carried ? [carried.id] : []))
      if (carried) refuseCarriedAudioPastRoom(c, carried, durationUs, landings.get(carried.to_layer))
      if (partners && !partnersCanCross(c, partners, members, landings.get(partners.to.id), durUs)) partners = null
      const authorized = new Map([[toLayer, fromLayer]])
      if (partners) authorized.set(partners.to.id, partners.from.id)
      if (carried) authorized.set(carried.to_layer, carried.from_layer)
      const staying = run.filter((id) => authorized.has(id) || c.transitions.some((t) => t.from_layer === id || t.to_layer === id))
      refuseRunCollisions(c, staying, members, landings, authorized)
      sweepRun(c, landings)
      if (carried) settleAudioTransition(c, carried)
      bounceCollidingSiblings(p, c, idGen, run, staying, bounces)
      extendedUs = 0
    }
    applyDurationAutofit(c) // both adjacent branches retime an edge (A.end grows / B's run moves)
  } else {
    durUs = wholeFrameDurationUs(c, toStart, durationUs)
    if (curOverlap === durUs) { extendedUs = 0 /* pre-positioned; pure placement — overlap under BOTH placements; nothing moves, no autofit */ }
    else throw new CommandFailure({ error: 'TransitionLayersNotAdjacent', from: fromLayer, to: toLayer, duration: durUs })
  }

  const id = idGen() // after ALL checks, before commit's validate (keystone)
  c.transitions.push({ id, from_layer: fromLayer, to_layer: toLayer, duration_us: durUs, kind, extended_us: extendedUs })
  // Both cuts sit on the same canonical frame and both incoming layers moved by
  // the same travel, so the audio overlap is the visual one to the microsecond.
  if (partners) c.transitions.push({
    id: idGen(), from_layer: partners.from.id, to_layer: partners.to.id,
    duration_us: durUs, kind: { kind: 'Crossfade' }, extended_us: extendedUs,
  })
  return { id, bounces }
}

/** update_transition — patch { duration_us?, kind?, extended_us? } on one
 *  transition (direction rides inside kind). Patch semantics so the actor
 *  exposes it as ONE recorded command (one undo step). Mints no ids. A locked
 *  home lane or participant refuses the whole patch (TrackLocked /
 *  LayerLocked, kind-only included).
 *
 *  The targets (d′, e′) fully determine both window edges, anchored on A's
 *  sacred end S: A.end′ = S + e′ frames and B.start′ = A.end′ − d′ frames, all
 *  on canonical boundaries. An explicit NEGATIVE e′ is legal and aims A.end′
 *  LEFT of S — return all borrow, then trim A's real tail by the remainder
 *  (the chip's right edge dragged past S, spec D6); it is the only operation
 *  that moves the sacred end. Requested µs values round to whole frames first,
 *  so a request that rounds to the current values stays a full no-op. When
 *  `extended_us` is OMITTED the routing is sanctity-preferring (ADR 0048):
 *  growth never borrows (e′ = e, B moves left); shrink returns borrowed handle
 *  first (e′ = max(0, e − Δd)) and moves B right by the remainder. Only an
 *  explicit `extended_us` can grow the borrow, and ONLY that path (e′ > e)
 *  gets the tail-handle pre-check — shrinking and pure-placement growth touch
 *  no source material.
 *
 *  B's move carries its run (incomingRun) by the same travel, as an overlap
 *  add does (ADR 0048): a following transition B→C moves with B and keeps its
 *  overlap. A window that moves B left may take no more of either clip than
 *  the transition on its other edge leaves (roomForWindowUs), refused up front
 *  as TransitionDurationOutOfRange. A transition into the run from a layer
 *  that stays, other than this one and its linked audio transition, refuses
 *  up front too (refuseBrokenIncoming), and so does a resize that would grow
 *  that linked audio transition past its audio layers' room, as an add does
 *  (refuseCarriedAudioPastRoom). Collisions from the run's move and a negative B
 *  start are deliberately NOT checked here: commit's validate is the backstop
 *  (LayerOverlap / NegativeLayerStart → whole-commit refusal; update mints no
 *  id) — no clamping, no bouncing.
 *
 *  Kind change is a pure field swap, never geometry; an audio transition keeps
 *  Crossfade. An audio transition's own edit that would move its incoming layer
 *  refuses when that carries picture (AudioTransitionMovesPicture). A visual
 *  transition's linked audio transition follows: its outgoing end moves by the
 *  same frames, returning no more than its own borrow (planAudioCarry), its
 *  incoming layer moves as a run member, and
 *  its duration settles on the landed overlap (ADR 0177). */
export function applyUpdateTransition(p: Project, transitionId: Uuid, patch: { duration_us?: number; kind?: Transition['kind']; extended_us?: number }): void {
  const { comp: c, transition: tr } = requireTransition(p, transitionId)
  // Whole-command lock gate, kind-only patches included (see
  // checkTransitionLocks). Either participant locates the shared lane; a
  // healthy state always has both (reconcile drops orphans on every commit).
  const located = [locateLayerIn(c, tr.from_layer), locateLayerIn(c, tr.to_layer)].filter((loc) => loc !== null)
  const gateLoc = located[0]
  if (gateLoc) checkTransitionLocks(c, gateLoc.trackIndex, located.map((loc) => loc.layer))
  const audioPair = gateLoc?.layer.params.kind === 'Audio'
  if (gateLoc && audioPair && patch.kind !== undefined) checkAudioKind(gateLoc.layer, patch.kind)
  const linkedAudio = audioPair ? null : linkedAudioTransition(c, tr)
  const requestedDur = patch.duration_us
  const requestedExt = patch.extended_us
  if (requestedDur !== undefined || requestedExt !== undefined) {
    if (requestedDur !== undefined && requestedDur <= 0)
      throw new CommandFailure({ error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: transitionId, duration: requestedDur } })
    const fromLoc = locateLayerIn(c, tr.from_layer)
    if (!fromLoc) throw new CommandFailure({ error: 'LayerNotFound', layer: tr.from_layer })
    const toLoc = locateLayerIn(c, tr.to_layer)
    if (!toLoc) throw new CommandFailure({ error: 'LayerNotFound', layer: tr.to_layer })
    const fromLayerObj = fromLoc.layer
    const toLayerObj = toLoc.layer
    const { num, den } = c.fps

    // Current geometry in frame indices. A.end and S are canonical boundaries
    // (S by the extended_us invariant), so the differences are exact counts.
    const endFrame = frameIndexRound(fromLayerObj.t_end_us, num, den)
    const sFrame = frameIndexRound(fromLayerObj.t_end_us - tr.extended_us, num, den)
    const eFrames = endFrame - sFrame
    const dFrames = endFrame - frameIndexRound(toLayerObj.t_start_us, num, den)

    const dTargetFrames = requestedDur !== undefined ? requestedFrames(c, requestedDur, 'duration_us') : dFrames
    let eTargetFrames: number
    if (requestedExt !== undefined) {
      // Explicit target: the only path that can GROW e, and — when negative —
      // the only path that can move the sacred end LEFT (the genuine tail trim;
      // the frame formulas below already land A.end′ at S + e′ for e′ < 0, and
      // shrinkLayerTEnd keeps src_out in sync). D5 routing never produces
      // either direction, so who touched A's material is always attributable to
      // a deliberate act. e′ ≤ d′ is a request-shape constraint on the
      // frame-rounded values the apply will use; the stored counter clamps at 0
      // below, so validate's structural rule stays intact.
      eTargetFrames = frameIndexRound(requestedExt, num, den)
      if (eTargetFrames > dTargetFrames)
        throw new CommandFailure({ error: 'InvalidArgument', field: 'extended_us', detail: `${requestedExt}µs exceeds the transition duration; extended_us is at most duration_us (a negative value is a deliberate tail trim)` })
    } else {
      // Sanctity-preferring routing (ADR 0048): growth keeps e′ = e; shrink returns
      // the borrow first and moves B right only for the remainder. Both stay in
      // [0, d′] by construction (e ≤ d, so e − (d − d′) ≤ d′).
      const deltaDFrames = dTargetFrames - dFrames
      eTargetFrames = deltaDFrames >= 0 ? eFrames : Math.max(0, eFrames + deltaDFrames)
    }

    const newEndUs = timeUsAtFrame(sFrame + eTargetFrames, num, den)
    const newStartUs = timeUsAtFrame(sFrame + eTargetFrames - dTargetFrames, num, den)
    const endDelta = newEndUs - fromLayerObj.t_end_us
    const startDelta = newStartUs - toLayerObj.t_start_us
    if (endDelta !== 0 || startDelta !== 0) {
      // A run moving left keeps the room rule add_transition's overlap
      // placement keeps (windowRoomFrames). When B stays, nothing is carried
      // and an A end grown past B's room is validate's LayerOverlap.
      if (startDelta < 0 && dTargetFrames > windowRoomFrames(c.transitions, fromLayerObj, toLayerObj, sFrame + eTargetFrames, frameOf(c)))
        throw new CommandFailure({ error: 'ValidationFailed', detail: { rule: 'TransitionDurationOutOfRange', transition: transitionId, duration: requestedDur ?? newEndUs - newStartUs } })
      // Lock and broken-transition refusals before any write.
      const run = startDelta !== 0 ? incomingRun(c, tr.to_layer, tr.from_layer, 'update') : []
      if (audioPair) refuseMovingPicture(c, run)
      const landings = shiftedSpans(c, run, { fromUs: toLayerObj.t_start_us, toUs: newStartUs })
      refuseBrokenIncoming(c, new Set(run), landings, new Set(linkedAudio ? [tr.id, linkedAudio.id] : [tr.id]))
      const audioBorrowFrames = Math.max(eTargetFrames, 0) - eFrames
      const audioTrimFrames = Math.min(eTargetFrames, 0)
      if (linkedAudio)
        refuseCarriedAudioPastRoom(c, linkedAudio, requestedDur ?? newEndUs - newStartUs, landings.get(linkedAudio.to_layer), audioCarryFrames(c, linkedAudio, audioBorrowFrames, audioTrimFrames))
      if (endDelta > 0) {
        // e′ > e is the ONLY handle-consuming direction, so only it pre-checks.
        const available = tailHandleUs(p, fromLayerObj)
        if (available < endDelta)
          throw new CommandFailure({ error: 'TransitionInsufficientHandle', layer: tr.from_layer, available_us: available })
      }
      const carryAudio = linkedAudio && planAudioCarry(p, c, tr.from_layer, linkedAudio, audioBorrowFrames, audioTrimFrames)
      // Never planBorrowReturn here: this transition stays and needs its
      // outgoing clip, so a target that leaves the clip nothing is refused by
      // validate instead of deleting the clip under it.
      if (endDelta > 0) extendLayerTEnd(fromLayerObj, endDelta)
      else if (endDelta < 0) shrinkLayerTEnd(fromLayerObj, -endDelta)
      if (carryAudio) carryAudio()
      sweepRun(c, landings)
      tr.duration_us = newEndUs - newStartUs
      // Negative e′ (tail trim) stores 0, never a negative counter: the trim
      // moved the sacred end itself, so post-commit NOTHING is borrowed.
      tr.extended_us = Math.max(0, newEndUs - timeUsAtFrame(sFrame, num, den))
      if (linkedAudio) settleAudioTransition(c, linkedAudio)
      applyDurationAutofit(c)
    }
  }
  if (patch.kind !== undefined) tr.kind = patch.kind
}

/** Destination-collision pre-check for remove's restore move: each run
 *  member's landing (the same map sweepRun writes, so the check and the write
 *  cannot round apart) must not overlap any NON-moving layer of its own
 *  overlap class on its track.
 *  `shrunkFromEnd` substitutes the outgoing layer's post-restore end (S) so the
 *  incoming layer landing flush against it — the whole point of the restore —
 *  is not misread as a collision with the not-yet-shrunk tail. Throws the
 *  structured refusal naming the member that cannot land; the system never
 *  makes room (the user may have filled the vacated gap deliberately).
 *  `crossing` is a linked audio transition: its own record authorizes its
 *  overlap until it settles, so its incoming layer may land over its outgoing
 *  one. */
function precheckRestoreCollision(c: Composition, landings: ReadonlyMap<Uuid, { tStartUs: number; tEndUs: number }>, fromLayer: Uuid, shrunkFromEnd: number | null, crossing: Transition | null): void {
  for (const [id, { tStartUs: destStart, tEndUs: destEnd }] of landings) {
    const loc = locateLayerIn(c, id)
    if (!loc) continue
    const l = loc.layer
    const cls = l.params.kind === 'Audio' ? 'audio' : 'visual'
    for (const other of loc.track.layers) {
      if (landings.has(other.id)) continue
      if ((other.params.kind === 'Audio' ? 'audio' : 'visual') !== cls) continue
      if (crossing && id === crossing.to_layer && other.id === crossing.from_layer) continue
      const otherEnd = shrunkFromEnd !== null && other.id === fromLayer ? shrunkFromEnd : other.t_end_us
      if (destStart < otherEnd && other.t_start_us < destEnd)
        throw new CommandFailure({ error: 'TransitionRestoreCollision', layer: id })
    }
  }
}

/** remove_transition — remove by id and undo the transition's OWN geometry,
 *  routed by provenance: shrink the outgoing layer's tail by `extended_us`
 *  (back to its sacred end S — only borrowed material is returned, never real
 *  content of a pre-positioned overlap) and move the incoming layer RIGHT by
 *  `duration_us − extended_us` (its run following by the same travel, as an
 *  overlap add's does: a following B→C moves with B and keeps its overlap),
 *  restoring adjacency exactly: B.start′ = S = A.end′. Since e ≤ d
 *  the move is never negative, so B cannot cross 0 here. An outgoing layer
 *  made of nothing but borrowed material (S = A.start) is deleted instead
 *  (planBorrowReturn); then e = d, so nothing moves.
 *
 *  A locked home lane or participant refuses first (TrackLocked /
 *  LayerLocked), then a locked run member, then the restore move is
 *  pre-checked for destination collisions (TransitionRestoreCollision) and
 *  for a transition into the run from a layer that stays
 *  (refuseBrokenIncoming) — all BEFORE anything mutates; an unlocatable
 *  from_layer/to_layer skips that half (tolerance for a participant a prior
 *  edit removed).
 *
 *  An audio transition whose restore move would carry picture moves no one
 *  in time (ADR 0177): the borrow is returned as above, and the incoming Audio
 *  layer, still overlapping by `duration_us − extended_us`, changes to a free
 *  lane (minting one when none is free) with the audio its crossfades lead
 *  into. A visual transition's linked audio
 *  transition follows the restore: its outgoing layer returns all the audio
 *  borrows, whatever the visual borrowed. */
export function applyRemoveTransition(p: Project, transitionId: Uuid, idGen: IdGen): void {
  const { comp: c, transition: tr, index: idx } = requireTransition(p, transitionId)
  const moveUs = tr.duration_us - tr.extended_us // ≥ 0: validate holds e ≤ d
  const fromLoc = locateLayerIn(c, tr.from_layer)
  const toLoc = locateLayerIn(c, tr.to_layer)
  // Whole-command lock gate on whichever participant halves still exist —
  // lock outranks the collision pre-check below (see checkTransitionLocks).
  for (const loc of [fromLoc, toLoc]) if (loc) checkTransitionLocks(c, loc.trackIndex, [loc.layer])
  const audioPair = (fromLoc ?? toLoc)?.layer.params.kind === 'Audio'
  const returnBorrow = fromLoc ? planBorrowReturn(p, fromLoc.layer, tr.extended_us) : null

  if (audioPair && toLoc && moveUs > 0
    && [...runMembers(c, tr.to_layer).keys()].some((id) => locateLayerIn(c, id)?.layer.params.kind !== 'Audio')) {
    // The incoming audio and the audio its crossfades lead into change lane
    // together, so each crossfade keeps both its layers on one lane.
    const chain = [tr.to_layer]
    for (;;) {
      const next = c.transitions.find((t) => t.from_layer === chain[chain.length - 1])
      if (!next) break
      chain.push(next.to_layer)
    }
    const layers = chain.map((id) => locateLayerIn(c, id)!.layer)
    for (const l of layers) {
      if (linkSiblingsExcluding(c, l.id).length > 0) checkLinkLock(c, l.id, [l.id])
      else if (l.locked) throw new CommandFailure({ error: 'LayerLocked', layer: l.id })
    }
    c.transitions.splice(idx, 1)
    returnBorrow?.()
    const free = pickFreeOverlayTrack(c, layers[0].t_start_us, Math.max(...layers.map((l) => l.t_end_us)))
    const destId = free ?? applyAddTrack(p, idGen, null, undefined, c.id)
    const dest = c.tracks.find((t) => t.id === destId)!
    for (const layer of layers) {
      toLoc.track.layers.splice(toLoc.track.layers.indexOf(layer), 1)
      const at = dest.layers.findIndex((x) => x.t_start_us > layer.t_start_us)
      dest.layers.splice(at < 0 ? dest.layers.length : at, 0, layer)
    }
    applyDurationAutofit(c)
    return
  }

  const linkedAudio = audioPair ? null : linkedAudioTransition(c, tr)
  let landings = new Map<Uuid, { tStartUs: number; tEndUs: number }>()
  if (toLoc && moveUs > 0) {
    // Lock, collision and broken-transition refusals before any write.
    const run = incomingRun(c, tr.to_layer, tr.from_layer, 'remove')
    // Stated from the incoming layer's start, the instant the restore names.
    landings = shiftedSpans(c, run, travelBy(toLoc.layer.t_start_us, moveUs))
    const shrunkFromEnd = fromLoc ? fromLoc.layer.t_end_us - tr.extended_us : null
    precheckRestoreCollision(c, landings, tr.from_layer, shrunkFromEnd, linkedAudio)
    refuseBrokenIncoming(c, new Set(run), landings, new Set(linkedAudio ? [tr.id, linkedAudio.id] : [tr.id]))
  }
  // The visual outgoing end returns its borrow; the audio returns all of its
  // own, which an audio edit may have made shorter or longer, so both cuts
  // come back.
  const carryAudio = linkedAudio && fromLoc ? planAudioCarry(p, c, tr.from_layer, linkedAudio, -Infinity) : null

  c.transitions.splice(idx, 1)
  returnBorrow?.()
  if (carryAudio) carryAudio()
  sweepRun(c, landings)
  if (linkedAudio) settleAudioTransition(c, linkedAudio)
  applyDurationAutofit(c)
}
