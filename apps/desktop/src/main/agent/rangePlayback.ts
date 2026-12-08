// apps/desktop/src/main/agent/rangePlayback.ts
// What plays in a time range of a composition, and where — if anywhere — that
// content plays now (ADR 0117). The tack store records one `Playback` per tack
// and `replay`s it on every read. What "plays the same" means is the content
// signature's (`state/contentSignature.ts`), shared with Review; this module
// owns locating the recorded content again.
//
// A replay reads only the record and the project it is given, never the edits
// between them: an edit and its undo, or a move and a move back, read alike.
//
// Cost: every tack is replayed on every commit. The composition's slices are
// kept per composition object (immer keeps an unedited one across commits),
// the layers by id and by content are indexed per composition object, where a
// layer shows a recorded instant is kept per layer object, and a replay
// against the very slices it last compared at the same place answers without
// comparing.
import type { Composition, Layer, Project, Track } from '../state/model'
import { hasSourceWindow } from '../state/mutations/helpers'
import {
  contentHash, instantAt, matchedTime, mediaIdentity, placeOf, playsAsRecorded, playsByPosition, recordStretch, timelineOf,
  type Recording, type Timeline,
} from '../state/contentSignature'
import type { SourceInstant } from '../state/summary'
import { sourceIn, sourceOut } from '../../renderer/layerTiming'
import { addTime, compareTime, exactTime, ZERO_TIME } from '../../renderer/timeMapping'
import type { TackFollows } from '../../shared/agent-activity'

/** One layer the range covered, as locating reads it: the recorded object,
 *  how far into the range its part starts, the content time it starts on,
 *  and what the project's tables said of it then — whether it plays by
 *  position (`playsByPosition`), which content it shows (`contentKey`), and
 *  whether that names a medium by its id, its hash still pending. */
interface Covered { layer: Layer; from: number; at: SourceInstant; timed: boolean; content: string | null; pending: boolean }

/** What played in a range when it was recorded. Opaque: only `replay` reads it. */
export interface Playback {
  readonly composition_id: string
  readonly t_us: number
  readonly end_t_us: number | null
  readonly recording: Recording
  /** Every layer the range covered, in track order, then by start. */
  readonly covered: readonly Covered[]
}

/** Where a recorded range sits now and whether it plays what it did. The range
 *  keeps its length; `follows` is the layer that placed it, null when none
 *  still shows what it covered and the range stayed where it was recorded. */
export interface Replay {
  composition_id: string
  t_us: number
  end_t_us: number | null
  same: boolean
  follows: TackFollows | null
}

/** A track's layers by start, with the running maximum of their ends. */
interface TrackIndex { layers: Layer[]; maxEnd: number[] }
const trackIndexes = new WeakMap<Track, TrackIndex>()
function trackIndex(track: Track): TrackIndex {
  let index = trackIndexes.get(track)
  if (!index) {
    const layers = [...track.layers].sort((a, b) => a.t_start_us - b.t_start_us)
    const maxEnd: number[] = []
    for (const l of layers) maxEnd.push(Math.max(maxEnd.at(-1) ?? -Infinity, l.t_end_us))
    trackIndexes.set(track, index = { layers, maxEnd })
  }
  return index
}

/** The layers of `track` overlapping `[tUs, endTUs)` — or showing at `tUs`
 *  for a point — by start. Every layer before the first whose running end
 *  passes `tUs` ends at or before it. */
function overlapping(track: Track, tUs: number, endTUs: number | null): Layer[] {
  const { layers, maxEnd } = trackIndex(track)
  let lo = 0, hi = layers.length
  while (lo < hi) { const mid = (lo + hi) >> 1; if (maxEnd[mid]! > tUs) hi = mid; else lo = mid + 1 }
  const out: Layer[] = []
  for (let i = lo; i < layers.length; i++) {
    const l = layers[i]!
    if (endTUs === null ? l.t_start_us > tUs : l.t_start_us >= endTUs) break
    if (l.t_end_us > tUs) out.push(l)
  }
  return out
}

/** Record what plays in `[tUs, endTUs)` of composition `compositionId` — or
 *  at the instant `tUs` for a point. The composition must exist. */
export function recordPlayback(p: Project, compositionId: string, tUs: number, endTUs: number | null): Playback {
  const c = p.compositions[compositionId]
  if (!c) throw new Error(`recordPlayback: composition ${compositionId} not found`)
  const covered: Covered[] = []
  for (const track of c.tracks) for (const layer of overlapping(track, tUs, endTUs)) {
    const start = Math.max(layer.t_start_us, tUs)
    covered.push({
      layer, from: start - tUs, at: instantAt(layer, start), timed: playsByPosition(p, layer), content: contentKey(p, layer),
      pending: 'media' in layer.params && contentHash(p, layer.params.media) === null,
    })
  }
  return { composition_id: compositionId, t_us: tUs, end_t_us: endTUs, recording: recordStretch(p, c, tUs, endTUs), covered }
}

/** Which content a layer with a source shows in `project`, without its
 *  values: a medium by its bytes, as the content signature names it
 *  (`mediaIdentity`); a Motif by id alone, so an edited Motif is still found
 *  where it plays. */
function contentKey(project: Project, l: Layer): string | null {
  const p = l.params
  switch (p.kind) {
    case 'VideoClip': case 'Audio': case 'ImageOverlay': return `${p.kind}:${mediaIdentity(project, p.media)}`
    case 'CompositionRef': return `${p.kind}:${p.composition}`
    case 'Motif': return `${p.kind}:${p.motif_id}`
    case 'Text': case 'Color': return null
  }
}

/** The content to find `x` by in `p`: as recorded, or by the hash `p` has
 *  read since for a medium recorded while its hash was pending. */
function contentIn(p: Project, x: Covered): string | null {
  return x.pending ? contentKey(p, x.layer) : x.content
}

/** A composition's layers by id, in track order, then by start. */
const layerIndexes = new WeakMap<Composition, Map<string, Layer>>()
function layerIndex(c: Composition): Map<string, Layer> {
  let byId = layerIndexes.get(c)
  if (!byId) {
    byId = new Map()
    for (const track of c.tracks) for (const layer of trackIndex(track).layers) byId.set(layer.id, layer)
    layerIndexes.set(c, byId)
  }
  return byId
}

/** A composition's layers with a source by content in project `p`, in track
 *  order, then by start: kept per composition object while the pool, which
 *  names media by their bytes, is the same. */
interface ContentIndex { pool: Project['media_pool']; byContent: Map<string, Layer[]> }
const contentIndexes = new WeakMap<Composition, ContentIndex>()
function contentIndex(p: Project, c: Composition): Map<string, Layer[]> {
  let index = contentIndexes.get(c)
  if (!index || index.pool !== p.media_pool) {
    index = { pool: p.media_pool, byContent: new Map() }
    for (const track of c.tracks) for (const layer of trackIndex(track).layers) {
      const key = contentKey(p, layer)
      if (key === null) continue
      const at = index.byContent.get(key)
      if (at) at.push(layer); else index.byContent.set(key, [layer])
    }
    contentIndexes.set(c, index)
  }
  return index.byContent
}

function layerById(p: Project, id: string): { layer: Layer; composition: Composition } | null {
  for (const composition of Object.values(p.compositions)) {
    const layer = layerIndex(composition).get(id)
    if (layer) return { layer, composition }
  }
  return null
}

/** Where `layer` shows content time `at` now — null when it no longer shows
 *  it (outside its half-open `[in, out)` window, the hibernation rule anchored
 *  markers follow) — kept per layer object and recorded instant. Not
 *  frame-snapped: a tack follows displacement, and snapping would shift a
 *  just-created range over audio whose source is slipped by samples, so its
 *  content sits between video frames. */
const shown = new WeakMap<Layer, WeakMap<SourceInstant, number | null>>()
function shownAt(layer: Layer, at: SourceInstant): number | null {
  let byAt = shown.get(layer)
  if (!byAt) shown.set(layer, byAt = new WeakMap())
  const kept = byAt.get(at)
  if (kept !== undefined) return kept
  const time = addTime(exactTime(at.src_us), at.src_fraction ?? ZERO_TIME)
  const shows = compareTime(time, sourceIn(layer.params)) >= 0 && compareTime(time, sourceOut(layer)) < 0
  const t = shows ? placeOf(layer, at) : null
  byAt.set(at, t)
  return t
}

/** How far `now` moved the content of `was`, a layer whose content holds no
 *  clock of its own (a text, a colour, a still image): of its two clocks —
 *  counted from its start and from its end — the one under which more of it
 *  plays what it played, then the smaller move. Review's two displacements
 *  for these kinds, and its ranking. */
const clockShifts = new WeakMap<Layer, WeakMap<Layer, number>>()
function clockShift(was: Layer, now: Layer): number {
  let byNow = clockShifts.get(was)
  if (!byNow) clockShifts.set(was, byNow = new WeakMap())
  let shift = byNow.get(now)
  if (shift === undefined) {
    const fromStart = now.t_start_us - was.t_start_us, fromEnd = now.t_end_us - was.t_end_us
    if (fromStart === fromEnd) shift = fromStart
    else {
      const a = matchedTime(was, now, fromStart), b = matchedTime(was, now, fromEnd)
      shift = a !== b ? (a > b ? fromStart : fromEnd) : Math.abs(fromEnd) < Math.abs(fromStart) ? fromEnd : fromStart
    }
    byNow.set(now, shift)
  }
  return shift
}

/** Where `now`, the layer `x` was recorded on or one showing its content,
 *  plays the start of `x`'s part — null when it does not play it.
 *  `recordedAt`: where that part started. */
function placeOnLayer(x: Covered, now: Layer, recordedAt: number): number | null {
  if (x.timed) return shownAt(now, x.at)
  const t = recordedAt + clockShift(x.layer, now)
  return t >= now.t_start_us && t < now.t_end_us ? t : null
}

function followsOf(layer: Layer, x: Covered, t_us: number): TackFollows {
  return {
    layer_id: layer.id, t_us,
    ...(hasSourceWindow(layer.params) ? { src_us: x.at.src_us, ...(x.at.src_fraction ? { src_fraction: x.at.src_fraction } : {}) } : {}),
  }
}

/** Where the content `pb` covered plays now: the first covered layer, in track
 *  order, whose own id still plays its part — into another composition too, as
 *  a clip moved into a Group takes its anchored markers; else, for content
 *  with a source, the layer of the recorded composition showing the same
 *  content nearest where it played (a still image placed along its clocks, as
 *  `placeOnLayer` places it). A text or a colour is found by its id only: it
 *  has no content to tell one copy from another. Null when none. */
function locate(p: Project, pb: Playback): { composition: Composition; t: number; follows: TackFollows } | null {
  for (const x of pb.covered) {
    const found = layerById(p, x.layer.id)
    const t = found ? placeOnLayer(x, found.layer, pb.t_us + x.from) : null
    if (t !== null) return { composition: found!.composition, t: t - x.from, follows: followsOf(found!.layer, x, t) }
  }
  const c = p.compositions[pb.composition_id]
  if (!c) return null
  const byContent = contentIndex(p, c)
  for (const x of pb.covered) {
    const key = contentIn(p, x)
    if (key === null) continue
    const was = pb.t_us + x.from
    let best: { layer: Layer; t: number } | null = null
    for (const layer of byContent.get(key) ?? []) {
      const t = placeOnLayer(x, layer, was)
      if (t !== null && (best === null || Math.abs(t - was) < Math.abs(best.t - was))) best = { layer, t }
    }
    if (best) return { composition: c, t: best.t - x.from, follows: followsOf(best.layer, x, best.t) }
  }
  return null
}

/** The slices a playback was last compared against, where, and the answer. */
interface LastReplay { timeline: Timeline; t: number; same: boolean }
const lastReplays = new WeakMap<Playback, LastReplay>()

/** Where `pb` plays in `p` now: moved as far as its content moved
 *  (`locate`), or where it was recorded when nothing locates it; null once
 *  that composition is gone. A range moved before zero is held at zero, and
 *  plays differently there. `same` reads the content signature at that place
 *  against the record. */
export function replay(p: Project, pb: Playback): Replay | null {
  const found = locate(p, pb)
  const composition = found?.composition ?? p.compositions[pb.composition_id]
  if (!composition) return null
  const t = found ? Math.max(0, found.t) : pb.t_us
  const end = pb.end_t_us === null ? null : t + pb.end_t_us - pb.t_us
  // Kept slices stay one object while the composition, its role gains, the
  // Motif revisions it plays and every Group it shows do: the same answer.
  const timeline = timelineOf(p, composition)
  const last = lastReplays.get(pb)
  let same: boolean
  if (last && last.timeline === timeline && last.t === t) same = last.same
  else {
    same = playsAsRecorded(pb.recording, p, composition, t)
    lastReplays.set(pb, { timeline, t, same })
  }
  return { composition_id: composition.id, t_us: t, end_t_us: end, same, follows: found?.follows ?? null }
}
