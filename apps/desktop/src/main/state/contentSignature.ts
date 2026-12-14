// apps/desktop/src/main/state/contentSignature.ts
//
// What plays over a stretch of a composition, and whether two stretches play
// the same: the content signature Review aligns (ADR 0169) and a tack records
// (ADR 0117). Owns slicing a composition into what plays, the shift-free
// comparison of two stretches and the record of one stretch. Not Review's
// alignment, classification or sync (`reviewRanges.ts`), nor where a tack's
// recorded content plays now (`agent/rangePlayback.ts`).
import { keyTimeUs } from '../../shared/keyframe'
import { textAnimationSpans } from '../../shared/textAnimation'
import { motifEntry } from '../../shared/motifs/projectMotifs'
import { localAtContent } from '../../renderer/layerTiming'
import { addTime, approximateTime, exactTime, ZERO_TIME } from '../../renderer/timeMapping'
import { playbackValues } from './playbackValues'
import type { Composition, Layer, Project, Transition } from './model'
import { sourceInstantAt } from './mutations/markers'
import { isAnimatedImage } from './mutations/media'
import { jsonEqual } from './reviewEntities'
import type { SourceInstant } from './summary'

/** Compositions nest without cycles (validate); this only keeps a malformed
 *  project from recursing without end. */
export const MAX_NESTING = 32

// ── Slices ────────────────────────────────────────────────────────────────────

/** One layer playing over a slice: the snapshot's own object, with what the
 *  project's tables say it plays (`itemOf`). */
export interface Item {
  layer: Layer
  role_gain_db: number
  /** What it plays, apart from its values (`itemKey`). */
  key: string
  /** Whether what it plays depends on where in it an instant falls (`playsByPosition`). */
  timed: boolean
}
/** A transition playing over a slice, and where it opens. */
export interface Played { tr: Transition; start: number }
/** A stretch over which the same items and transitions play. */
export interface Slice {
  start: number
  end: number
  /** Picture in track order, which stacks it; then sound by what it plays and
   *  where in it, since a mix has no order and a sound moved to another track
   *  plays the same. */
  items: readonly Item[]
  transitions: readonly Played[]
  /** What plays, without times or values: equal for any two slices that can
   *  play the same, save where one side names a medium by its id while its
   *  hash is pending (`keyAs`), so matching only compares slices that share
   *  one. */
  key: string
}
export interface Timeline {
  slices: readonly Slice[]
  /** Where the last layer that plays ends; nothing plays past it. */
  end: number
}

export const EMPTY_TIMELINE: Timeline = { slices: [], end: 0 }

const BLAKE3 = /^[0-9a-f]{64}$/i

/** The content hash the pool holds for a medium; null while an import still
 *  hashes it (`pending-…`), or for none at all. */
export function contentHash(p: Project, mediaId: string): string | null {
  const hash = p.media_pool[mediaId]?.file_hash_blake3
  return hash !== undefined && BLAKE3.test(hash) ? hash.toLowerCase() : null
}

/** Which file a medium plays, by its bytes (`contentHash`), so a file
 *  imported again plays the same as its first copy; by its id until the hash
 *  is known. A file overwritten outside the app keeps the item's recorded
 *  hash: the pool records only the bytes it imported (ADR 0153). */
export function mediaIdentity(p: Project, mediaId: string): string {
  return identityOf(contentHash(p, mediaId), mediaId)
}
const identityOf = (hash: string | null, mediaId: string) => hash !== null ? `blake3:${hash}` : `media:${mediaId}`

/** What a layer plays, apart from its values: a medium by its bytes
 *  (`mediaIdentity`); a Motif by the revision its project holds, so an edited
 *  Motif plays differently wherever it plays. */
function itemKey(project: Project, l: Layer): string {
  const p = l.params
  switch (p.kind) {
    case 'VideoClip': case 'Audio': case 'ImageOverlay': return `${p.kind}:${mediaIdentity(project, p.media)}`
    case 'CompositionRef': return `${p.kind}:${p.composition}`
    case 'Motif': return `${p.kind}:${p.motif_id}@${motifEntry(project.motifs, p.motif_id)?.revision ?? ''}`
    case 'Text': case 'Color': return p.kind
  }
}

/** `l` as an item of project `p`. */
export function itemOf(p: Project, l: Layer): Item {
  return { layer: l, role_gain_db: roleGain(p, l), key: itemKey(p, l), timed: playsByPosition(p, l) }
}

/** `x`'s key as side `S` reads it: a medium named by its id while its hash
 *  was pending is named by the hash `S` holds for that id, once it holds one —
 *  the hash that lands is that medium's own. */
function keyAs(S: Side, x: Item): string {
  const p = x.layer.params
  if (!('media' in p) || x.key !== `${p.kind}:${identityOf(null, p.media)}`) return x.key
  const hash = S.hash(p.media)
  return hash === null ? x.key : `${p.kind}:${identityOf(hash, p.media)}`
}

/** Whether `x` on side A and `y` on side B play the same thing. */
function sameThing(A: Side, x: Item, B: Side, y: Item): boolean {
  return x.key === y.key || keyAs(B, x) === keyAs(A, y)
}

/** Every keyframe time of an animated value under `value`, relative to its
 *  layer's start: where what a layer plays can change mid-slice. */
function keyTimes(value: unknown, out: number[]): void {
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) { for (const v of value) keyTimes(v, out); return }
  const record = value as Record<string, unknown>
  if (record.mode === 'Keyframed' && Array.isArray(record.value)) {
    for (const k of record.value as { t_us: number }[]) out.push(Math.round(keyTimeUs(k as Parameters<typeof keyTimeUs>[0])))
    return
  }
  for (const [k, v] of Object.entries(record)) if (k !== 'props') keyTimes(v, out)
}

/** Where a layer's own playback can change: its ends, its fades' ends, its
 *  keyframes. Splitting slices there lets a fade added to a long clip change
 *  only the fade's stretch. */
function layerBoundaries(l: Layer, out: number[]): void {
  out.push(l.t_start_us, l.t_end_us)
  const p = l.params
  if ('fade_in_us' in p) {
    if (p.fade_in_us > 0) out.push(l.t_start_us + p.fade_in_us)
    if (p.fade_out_us > 0) out.push(l.t_end_us - p.fade_out_us)
  }
  if (p.kind === 'Text') {
    const played = textAnimationSpans(p.intro, p.outro, l.t_end_us - l.t_start_us, [...p.content].length)
    // A third of a short layer is not a whole microsecond: rounding outward
    // keeps all of each preset in its own slice.
    if (played.intro > 0) out.push(l.t_start_us + Math.ceil(played.intro))
    if (played.outro > 0) out.push(l.t_end_us - Math.ceil(played.outro))
  }
  const times: number[] = []
  keyTimes(p, times)
  keyTimes(l.effects, times)
  for (const t of times) out.push(l.t_start_us + t)
}

export function transitionWindow(tr: Transition, layers: ReadonlyMap<string, Layer>): [number, number] | null {
  const incoming = layers.get(tr.to_layer), outgoing = layers.get(tr.from_layer)
  if (!incoming && !outgoing) return null
  const start = incoming?.t_start_us ?? (outgoing!.t_end_us - tr.duration_us)
  return [start, start + tr.duration_us]
}

/** A composition's slices, kept per composition object: a commit re-slices
 *  only the compositions it touched (immer keeps the rest), and a reader of
 *  both sides slices the baseline once. `tables`: what the project's tables
 *  said of each medium and Motif its layers play (`tableReads`), last found to
 *  hold for the pool and Motif table objects `pool` and `motifs`. */
interface Kept {
  roles: Project['audio_roles']
  pool: Project['media_pool']; motifs: Project['motifs']; tables: ReadonlyMap<string, string>
  inner: Map<string, Timeline>; timeline: Timeline
}
const kept = new WeakMap<Composition, Kept>()

/** Whether what `k`'s tables read still holds in `p`, remembering the tables
 *  it holds for, so an unchanged pool and Motif table cost no reads. */
function tablesHold(k: Kept, p: Project): boolean {
  if (k.pool === p.media_pool && k.motifs === p.motifs) return true
  for (const [ref, read] of k.tables) if (tableRead(p, ref) !== read) return false
  k.pool = p.media_pool; k.motifs = p.motifs
  return true
}

/** What the project's tables say of each medium and Motif `c`'s layers play —
 *  all an item's `key` and `timed` read from them — by medium or Motif. */
function tableReads(p: Project, c: Composition): Map<string, string> {
  const out = new Map<string, string>()
  for (const t of c.tracks) for (const l of t.layers) {
    const ref = tableRef(l)
    if (ref !== null && !out.has(ref)) out.set(ref, tableRead(p, ref))
  }
  return out
}
function tableRef(l: Layer): string | null {
  const p = l.params
  switch (p.kind) {
    case 'VideoClip': case 'Audio': return `media:${p.media}`
    case 'ImageOverlay': return `image:${p.media}`
    case 'Motif': return `motif:${p.motif_id}`
    case 'CompositionRef': case 'Text': case 'Color': return null
  }
}
function tableRead(p: Project, ref: string): string {
  const at = ref.indexOf(':'), table = ref.slice(0, at), id = ref.slice(at + 1)
  if (table === 'motif') return motifEntry(p.motifs, id)?.revision ?? ''
  return table === 'image' ? `${mediaIdentity(p, id)}/${imageTimed(p, id)}` : mediaIdentity(p, id)
}

/** The Group compositions `c` shows, by id. */
function referenced(c: Composition): Set<string> {
  const ids = new Set<string>()
  for (const t of c.tracks) for (const l of t.layers) if (l.params.kind === 'CompositionRef') ids.add(l.params.composition)
  return ids
}

/** `c`'s slices in project `p`: kept while `c`, the role gains, what the
 *  project's tables say of its media and Motifs, and every Group timeline it
 *  shows are the same. */
export function timelineOf(p: Project, c: Composition, depth = 0): Timeline {
  const refs = referenced(c)
  const inner = new Map<string, Timeline>()
  if (depth < MAX_NESTING) for (const id of refs) {
    const ic = p.compositions[id]
    if (ic) inner.set(id, timelineOf(p, ic, depth + 1))
  }
  const k = kept.get(c)
  const hasAudio = c.tracks.some(t => t.layers.some(l => l.params.kind === 'Audio'))
  if (k && (!hasAudio || k.roles === p.audio_roles) && k.inner.size === inner.size
    && [...inner].every(([id, tl]) => k.inner.get(id) === tl) && tablesHold(k, p)) return k.timeline
  const timeline = slice(p, c, inner)
  kept.set(c, { roles: p.audio_roles, pool: p.media_pool, motifs: p.motifs, tables: tableReads(p, c), inner, timeline })
  return timeline
}

/** The layers of `c` that play, track by track: a disabled layer, or one on a
 *  disabled track, plays nothing, as preview and export skip it. */
function playingTracks(c: Composition): Layer[][] {
  return c.tracks.filter(t => t.enabled).map(t => t.layers.filter(l => l.enabled))
}

function slice(p: Project, c: Composition, inner: ReadonlyMap<string, Timeline>): Timeline {
  const bounds: number[] = [0]
  const layers = new Map<string, Layer>()
  const playing = playingTracks(c)
  let end = 0
  for (const ls of playing) for (const l of ls) {
    layers.set(l.id, l)
    end = Math.max(end, l.t_end_us)
    layerBoundaries(l, bounds)
    if (l.params.kind !== 'CompositionRef') continue
    // What a Group shows changes where its composition's slices do: carry
    // those boundaries out through the Group's own timing.
    const tl = inner.get(l.params.composition)
    if (!tl) continue
    for (const s of tl.slices) {
      const t = l.t_start_us + Math.round(approximateTime(localAtContent(l.params, exactTime(s.start))))
      if (t > l.t_start_us && t < l.t_end_us) bounds.push(t)
    }
  }
  const windows = new Map<Transition, [number, number]>()
  for (const tr of c.transitions) {
    const w = transitionWindow(tr, layers)
    if (!w) continue
    windows.set(tr, w)
    bounds.push(w[0], w[1])
  }
  const sorted = [...new Set(bounds)].filter(t => t >= 0 && t <= end).sort((a, b) => a - b)
  // Each track's layers by start, walked once across the boundaries.
  const tracks = playing.map(ls => ls.sort((a, b) => a.t_start_us - b.t_start_us))
  const cursor = tracks.map(() => 0)
  const slices: Slice[] = []
  for (let i = 0; i + 1 < sorted.length; i++) {
    const s = sorted[i]!, e = sorted[i + 1]!
    const items: Item[] = [], sounds: Item[] = []
    tracks.forEach((ls, ti) => {
      while (cursor[ti]! < ls.length && ls[cursor[ti]!]!.t_end_us <= s) cursor[ti]! += 1
      for (let j = cursor[ti]!; j < ls.length && ls[j]!.t_start_us <= s; j++) {
        const l = ls[j]!
        if (l.t_end_us <= s) continue
        ;(l.params.kind === 'Audio' ? sounds : items).push(itemOf(p, l))
      }
    })
    // Two sounds of one file at one instant keep their track order.
    if (sounds.length > 1) sounds.sort((x, y) => x.key < y.key ? -1 : x.key > y.key ? 1 : instantAt(x.layer, s).src_us - instantAt(y.layer, s).src_us)
    for (const x of sounds) items.push(x)
    const transitions: Played[] = []
    for (const tr of c.transitions) { const w = windows.get(tr); if (w !== undefined && w[0] <= s && w[1] > s) transitions.push({ tr, start: w[0] }) }
    const key = items.length === 0 ? '' : `${items.map(x => x.key).join('|')}#${transitions.length}`
    slices.push({ start: s, end: e, items, transitions, key })
  }
  return { slices, end }
}

export function roleGain(p: Project, l: Layer): number {
  return l.params.kind === 'Audio' ? p.audio_roles[l.params.role]?.gain_db ?? 0 : 0
}

/** The slice of `tl` playing at `t`, or null past its end or before zero. */
export function sliceAt(tl: Timeline, t: number): Slice | null {
  const hit = tl.slices[firstEndingAfter(tl, t)]
  return hit && hit.start <= t ? hit : null
}

/** Where the next slice after `t` starts; nothing plays until then. */
export function nextStart(tl: Timeline, t: number): number {
  const s = tl.slices
  let lo = 0, hi = s.length
  while (lo < hi) { const mid = (lo + hi) >> 1; if (s[mid]!.start <= t) lo = mid + 1; else hi = mid }
  return s[lo]?.start ?? Infinity
}

/** The index of the first slice of `tl` ending after `t`. */
export function firstEndingAfter(tl: Timeline, t: number): number {
  const s = tl.slices
  let lo = 0, hi = s.length
  while (lo < hi) { const mid = (lo + hi) >> 1; if (s[mid]!.end <= t) lo = mid + 1; else hi = mid }
  return lo
}

// ── Plays the same ────────────────────────────────────────────────────────────

const instants = new WeakMap<Layer, Map<number, SourceInstant>>()
export function instantAt(layer: Layer, tUs: number): SourceInstant {
  let byT = instants.get(layer)
  if (!byT) instants.set(layer, byT = new Map())
  let at = byT.get(tUs)
  if (!at) byT.set(tUs, at = sourceInstantAt(layer, tUs))
  return at
}
/** The timeline instant at which `layer` shows content time `at` — outside its
 *  own span when it does not show it. */
export function placeOf(layer: Layer, at: SourceInstant): number {
  const time = addTime(exactTime(at.src_us), at.src_fraction ?? ZERO_TIME)
  return layer.t_start_us + Math.round(approximateTime(localAtContent(layer.params, time)))
}
const sameInstant = (a: SourceInstant, b: SourceInstant) =>
  a === b || (a.src_us === b.src_us && jsonEqual(a.src_fraction, b.src_fraction))

const verdicts = new WeakMap<Layer, WeakMap<Layer, Map<string, boolean>>>()
function sameValues(a: Layer, aOffset: number, b: Layer, bOffset: number, duration: number): boolean {
  if (a === b && aOffset === bOffset) return true
  // A layer only moved keeps its params and effects objects (immer), and what
  // it plays at the same offset into it is the same.
  if (aOffset === bOffset && a.params === b.params && a.effects === b.effects && a.enabled === b.enabled
    && a.metadata === b.metadata && a.t_end_us - a.t_start_us === b.t_end_us - b.t_start_us) return true
  let byB = verdicts.get(a)
  if (!byB) verdicts.set(a, byB = new WeakMap())
  let byOffsets = byB.get(b)
  if (!byOffsets) byB.set(b, byOffsets = new Map())
  const key = `${aOffset}:${bOffset}:${duration}`
  let same = byOffsets.get(key)
  if (same === undefined) byOffsets.set(key, same = jsonEqual(playbackValues(a, aOffset, duration), playbackValues(b, bOffset, duration)))
  return same
}

/** One side of a comparison: where it finds the timeline of a composition a
 *  Group layer on it shows, null for one it lacks, and the content hash it
 *  holds for a medium (`contentHash`), null for none. */
export interface Side { timeline(compositionId: string): Timeline | null; hash(mediaId: string): string | null }

/** A project as one side of a comparison. */
export function projectSide(p: Project): Side & { p: Project } {
  return { p, timeline: (id) => { const c = p.compositions[id]; return c ? timelineOf(p, c) : null }, hash: (id) => contentHash(p, id) }
}

/** Whether what `l` plays at an instant depends on where in it the instant
 *  falls, beyond the values `sameValues` compares from the stretch's start. A
 *  colour or a text has no source, and a still image shows one picture
 *  throughout (`isAnimatedImage`): their content time is only an offset, so
 *  comparing it would read the right half of a razor split, or the same
 *  picture placed again, as new. A text's entrance and exit play against the
 *  layer's own ends, and `sameValues` compares them from there, as it does a
 *  fade. An image the pool lacks keeps its content time. */
export function playsByPosition(p: Project, l: Layer): boolean {
  const params = l.params
  if (params.kind === 'Color' || params.kind === 'Text') return false
  return params.kind !== 'ImageOverlay' || imageTimed(p, params.media)
}
function imageTimed(p: Project, mediaId: string): boolean {
  const media = p.media_pool[mediaId]
  return media === undefined || isAnimatedImage(media.metadata)
}

/** The content time `x` plays at `t`: a timed item's source instant, an
 *  untimed one's offset from its own start. */
export function clockAt(x: Item, t: number): SourceInstant {
  return x.timed ? instantAt(x.layer, t) : { src_us: t - x.layer.t_start_us }
}
/** Where `x` plays content time `at`, read as `clockAt` reads it. */
export function placeAt(x: Item, at: SourceInstant): number {
  return x.timed ? placeOf(x.layer, at) : x.layer.t_start_us + at.src_us
}

/** Whether `x` at `ta` on side A and `y` at `tb` on side B start on the same
 *  content of the same thing, under the same role gain — the cheap half of
 *  playing the same. */
export function sameStart(A: Side, x: Item, ta: number, B: Side, y: Item, tb: number): boolean {
  return x.role_gain_db === y.role_gain_db && x.layer.params.kind === y.layer.params.kind && sameThing(A, x, B, y)
    && ((!x.timed && !y.timed) || sameInstant(instantAt(x.layer, ta), instantAt(y.layer, tb)))
}

/** How a comparison reads instants. Review's alignment never compares a
 *  zero-length stretch, so it leaves `points` off; a recording compares a
 *  point at its instant instead of passing it as empty. */
export interface Strictness { points: boolean }
const LOOSE: Strictness = { points: false }
const STRICT: Strictness = { points: true }

/** Whether `x` at `ta` on side A plays what `y` plays at `tb` on side B, for
 *  `d` µs, once they start the same (`sameStart`). */
export function sameRest(A: Side, x: Item, ta: number, B: Side, y: Item, tb: number, d: number, depth: number, strict = LOOSE): boolean {
  if (!sameValues(x.layer, ta - x.layer.t_start_us, y.layer, tb - y.layer.t_start_us, d)) return false
  const px = x.layer.params, py = y.layer.params
  if (px.kind !== 'CompositionRef' || py.kind !== 'CompositionRef') return true
  if (depth >= MAX_NESTING) return true
  const ca = A.timeline(px.composition), cb = B.timeline(py.composition)
  if (!ca || !cb) return !ca && !cb
  // Equal values include the rate, so both sides show as much of their Group.
  const ia = instantAt(x.layer, ta), ib = instantAt(y.layer, tb)
  const innerEnd = instantAt(x.layer, ta + d).src_us
  return sameStretch(A, ca, ia.src_us, B, cb, ib.src_us, Math.max(0, innerEnd - ia.src_us), depth + 1, strict)
}

function sameTransitions(a: Slice | null, ta: number, b: Slice | null, tb: number): boolean {
  const xs = a?.transitions ?? [], ys = b?.transitions ?? []
  return xs.length === ys.length && xs.every((x, i) => {
    const y = ys[i]!
    return x.tr.duration_us === y.tr.duration_us && jsonEqual(x.tr.kind, y.tr.kind) && ta - x.start === tb - y.start
  })
}

/** Whether two slices play the same from `ta` and `tb`, for `d` µs (both
 *  stretches inside their slice; null = nothing plays). */
export function samePiece(A: Side, a: Slice | null, ta: number, B: Side, b: Slice | null, tb: number, d: number, depth: number, strict = LOOSE): boolean {
  const xs = a?.items ?? [], ys = b?.items ?? []
  if (xs.length !== ys.length || !sameTransitions(a, ta, b, tb)) return false
  // Every item's start before any item's values: reused material that lines
  // up on one track fails on another without comparing values at all.
  for (let i = 0; i < xs.length; i++) if (!sameStart(A, xs[i]!, ta, B, ys[i]!, tb)) return false
  for (let i = 0; i < xs.length; i++) if (!sameRest(A, xs[i]!, ta, B, ys[i]!, tb, d, depth, strict)) return false
  return true
}

/** Whether `tla` from `ta` on side A plays what `tlb` plays from `tb` on side
 *  B, for `d` µs — across however many slices either side has there. */
export function sameStretch(A: Side, tla: Timeline, ta: number, B: Side, tlb: Timeline, tb: number, d: number, depth = 0, strict = LOOSE): boolean {
  if (d === 0 && strict.points) return samePiece(A, sliceAt(tla, ta), ta, B, sliceAt(tlb, tb), tb, 0, depth, strict)
  let pos = 0
  while (pos < d) {
    const sa = sliceAt(tla, ta + pos), sb = sliceAt(tlb, tb + pos)
    const nextA = sa ? sa.end - ta : nextStart(tla, ta + pos) - ta
    const nextB = sb ? sb.end - tb : nextStart(tlb, tb + pos) - tb
    const to = Math.min(nextA, nextB, d)
    if (!samePiece(A, sa, ta + pos, B, sb, tb + pos, to - pos, depth, strict)) return false
    pos = to
  }
  return true
}

/** How long `b` plays what `a` plays `delta` later, over the stretch both
 *  cover once `a` is moved by `delta`: Review's measure of a displacement,
 *  for two objects of one layer. Split where either one's playback can
 *  change, so a fade, a preset or a key counts only over its own stretch. */
export function matchedTime(a: Layer, b: Layer, delta: number): number {
  const lo = Math.max(a.t_start_us + delta, b.t_start_us), hi = Math.min(a.t_end_us + delta, b.t_end_us)
  if (hi <= lo) return 0
  const shifted: number[] = []
  layerBoundaries(a, shifted)
  const bounds = [lo, hi, ...shifted.map(t => t + delta)]
  layerBoundaries(b, bounds)
  const at = [...new Set(bounds)].filter(t => t >= lo && t <= hi).sort((x, y) => x - y)
  let matched = 0
  for (let i = 0; i + 1 < at.length; i++) {
    const u = at[i]!, v = at[i + 1]!
    if (sameValues(a, u - delta - a.t_start_us, b, u - b.t_start_us, v - u)) matched += v - u
  }
  return matched
}

// ── A recorded stretch ────────────────────────────────────────────────────────

/** What played over one stretch of a composition: its slices there, and the
 *  slices of each Group composition over what a Group showed of it. Holds the
 *  slices' own layer objects (immer never mutates them) and nothing else of
 *  the project, so it does not grow with later edits. */
export interface Recording {
  readonly t_us: number
  readonly end_t_us: number | null
  readonly timeline: Timeline
  readonly inner: ReadonlyMap<string, Timeline>
}

/** The slices of `tl` over `[lo, hi]`; the one at `lo` for a point. */
function within(tl: Timeline, lo: number, hi: number): Timeline {
  return { slices: tl.slices.filter(s => s.end > lo && s.start <= hi), end: tl.end }
}

/** Record what plays in `[tUs, endTUs)` of `c` — at the instant `tUs` for a point. */
export function recordStretch(p: Project, c: Composition, tUs: number, endTUs: number | null): Recording {
  const timeline = within(timelineOf(p, c), tUs, endTUs ?? tUs)
  /** Each Group composition shown, over all of it any Group showed. */
  const windows = new Map<string, [number, number]>()
  const visit = (tl: Timeline, t0: number, t1: number, depth: number) => {
    if (depth >= MAX_NESTING) return
    for (const s of tl.slices) for (const x of s.items) {
      const l = x.layer
      if (l.params.kind !== 'CompositionRef') continue
      const ic = p.compositions[l.params.composition]
      const a = Math.max(t0, s.start, l.t_start_us), b = Math.min(t1, s.end, l.t_end_us)
      if (!ic || b < a) continue
      const lo = instantAt(l, a).src_us, hi = instantAt(l, b).src_us
      const was = windows.get(ic.id)
      if (was && was[0] <= lo && was[1] >= hi) continue
      const w: [number, number] = was ? [Math.min(was[0], lo), Math.max(was[1], hi)] : [lo, hi]
      windows.set(ic.id, w)
      visit(within(timelineOf(p, ic), w[0], w[1]), w[0], w[1], depth + 1)
    }
  }
  visit(timeline, tUs, endTUs ?? tUs, 0)
  const inner = new Map<string, Timeline>()
  for (const [id, [lo, hi]] of windows) inner.set(id, within(timelineOf(p, p.compositions[id]!), lo, hi))
  return { t_us: tUs, end_t_us: endTUs, timeline, inner }
}

/** Whether `c` in `p`, from `tUs`, plays what `r` recorded: the same things
 *  on the same content with the same values, at every depth. */
export function playsAsRecorded(r: Recording, p: Project, c: Composition, tUs: number): boolean {
  // The record keeps no pool: its items' keys hold the hashes it read.
  const recorded: Side = { timeline: (id) => r.inner.get(id) ?? null, hash: () => null }
  const d = r.end_t_us === null ? 0 : r.end_t_us - r.t_us
  return sameStretch(recorded, r.timeline, r.t_us, projectSide(p), timelineOf(p, c), tUs, d, 0, STRICT)
}
