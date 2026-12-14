// apps/desktop/src/main/state/reviewRanges.ts
//
// Where a composition plays differently from the review baseline (ADR 0169):
// the changed ranges the review bands paint. Owns the in-order alignment of
// both sides and the classification of what stays unmatched; what plays over a
// stretch and whether two stretches play the same is the content signature's
// (`contentSignature.ts`). Not the entity diff (`reviewDiff.ts`) and not
// attribution: a range lists the entity changes playing in it and borrows
// their list (ADR 0115).
import type { Change, ChangeClass, ChangedRange, EntityKey } from '../../shared/review'
import { entityKey, rangeCauses } from '../../shared/review'
import type { AudioRole, Composition, Layer, MediaItem, Project, Transition } from './model'
import {
  EMPTY_TIMELINE, MAX_NESTING, clockAt, contentHash, firstEndingAfter, instantAt, itemOf, placeAt, projectSide, sameRest,
  samePiece, sameStart, sliceAt, timelineOf, transitionWindow, type Item, type Slice, type Timeline,
} from './contentSignature'
import { jsonEqual, trackOrderEqual } from './reviewEntities'

/** One side of the comparison: a project and its compositions' timelines. */
type Side = ReturnType<typeof projectSide>

// ── Matching ──────────────────────────────────────────────────────────────────

/** A stretch that plays the same on both sides, `delta` later now. */
interface Match {
  b0: number; b1: number
  c0: number; c1: number
  delta: number
  /** Every item on both sides is the same entity: a tie between equal content
   *  prefers the match that keeps identity. */
  sameEntity: boolean
}

/** The content time a slice's first item plays over it: two slices can only
 *  play the same where these overlap. */
function contentSpan(sl: Slice): [number, number] {
  const x = sl.items[0]!
  return [clockAt(x, sl.start).src_us, clockAt(x, sl.end).src_us]
}

/** Baseline slices that play the same things, by where in their first item's
 *  content they sit, for finding the ones a current slice overlaps. */
interface Bucket { slices: Slice[]; spans: [number, number][]; longest: number }

/** Every pair of slices that could play the same, verified. A pair is only
 *  tried when both play the same things and their first items' content
 *  overlaps, so a long film of reused material stays near linear. */
const bucketsKept = new WeakMap<Timeline, Map<string, Bucket>>()
function bucketsOf(tla: Timeline): Map<string, Bucket> {
  const hit = bucketsKept.get(tla)
  if (hit) return hit
  const byKey = new Map<string, Bucket>()
  for (const sl of tla.slices) {
    if (sl.key === '') continue
    let at = byKey.get(sl.key)
    if (!at) byKey.set(sl.key, at = { slices: [], spans: [], longest: 0 })
    at.slices.push(sl)
  }
  for (const bucket of byKey.values()) {
    const order = bucket.slices.map((sl, i) => ({ sl, span: contentSpan(sl), i })).sort((x, y) => x.span[0] - y.span[0])
    bucket.slices = order.map(o => o.sl)
    bucket.spans = order.map(o => o.span)
    bucket.longest = order.reduce((m, o) => Math.max(m, o.span[1] - o.span[0]), 0)
  }
  bucketsKept.set(tla, byKey)
  return byKey
}

function candidates(A: Side, tla: Timeline, B: Side, tlb: Timeline): Match[] {
  const byKey = bucketsOf(tla)
  const out: Match[] = []
  let lastDelta = 0
  for (const cs of tlb.slices) {
    if (cs.key === '') continue
    // Most of a film plays where it did, or as far off as what came just
    // before it: a slice that plays the same whole at that displacement needs
    // no search. Only a whole-slice match short-cuts — a partial one may be
    // beaten by another.
    const quick = (delta: number): boolean => {
      const bs = sliceAt(tla, cs.start - delta)
      if (!bs || bs.key !== cs.key || bs.start + delta > cs.start || bs.end + delta < cs.end) return false
      if (!samePiece(A, bs, cs.start - delta, B, cs, cs.start, cs.end - cs.start, 0)) return false
      out.push({ b0: cs.start - delta, b1: cs.end - delta, c0: cs.start, c1: cs.end, delta, sameEntity: bs.items.every((it, k) => it.layer.id === cs.items[k]!.layer.id) })
      lastDelta = delta
      return true
    }
    if (quick(lastDelta) || (lastDelta !== 0 && quick(0))) continue
    // Every baseline slice that plays the same over part of `cs` at `delta`.
    const along = (delta: number) => {
      for (let i = firstEndingAfter(tla, cs.start - delta); i < tla.slices.length && tla.slices[i]!.start < cs.end - delta; i++) {
        const bs = tla.slices[i]!
        if (bs.key !== cs.key) continue
        const c0 = Math.max(bs.start + delta, cs.start), c1 = Math.min(bs.end + delta, cs.end)
        if (c1 <= c0 || !samePiece(A, bs, c0 - delta, B, cs, c0, c1 - c0, 0)) continue
        out.push({ b0: c0 - delta, b1: c1 - delta, c0, c1, delta, sameEntity: bs.items.every((it, k) => it.layer.id === cs.items[k]!.layer.id) })
        lastDelta = delta
      }
    }
    const bucket = byKey.get(cs.key)
    if (!bucket) continue
    const endsTried = new Set<number>()
    const [from, to] = contentSpan(cs)
    // The first baseline span that could still reach `from`.
    let lo = 0, hi = bucket.spans.length
    const floor = from - bucket.longest
    while (lo < hi) { const mid = (lo + hi) >> 1; if (bucket.spans[mid]![0] < floor) lo = mid + 1; else hi = mid }
    for (let i = lo; i < bucket.spans.length && bucket.spans[i]![0] < Math.max(to, from + 1); i++) {
      const [s0, s1] = bucket.spans[i]!
      if (s1 <= from && !(s0 === s1 && s0 === from)) continue
      const bs = bucket.slices[i]!
      const x = bs.items[0]!, y = cs.items[0]!
      // A colour, a text or a still image has no source time to line up: its
      // content time counts from its own start, but an exit plays into its
      // end. Lining up the ends finds the tail a Delete start left where the
      // head was.
      const ends = y.layer.t_end_us - x.layer.t_end_us
      if (!x.timed && !y.timed && !endsTried.has(ends)) { endsTried.add(ends); along(ends) }
      // The displacement that lines up the first item's content: where the
      // baseline shows what the current slice opens on.
      const delta = cs.start - placeAt(x, clockAt(y, cs.start))
      const c0 = Math.max(bs.start + delta, cs.start), c1 = Math.min(bs.end + delta, cs.end)
      if (c1 <= c0) continue
      if (!samePiece(A, bs, c0 - delta, B, cs, c0, c1 - c0, 0)) continue
      const sameEntity = bs.items.every((it, k) => it.layer.id === cs.items[k]!.layer.id)
      out.push({ b0: c0 - delta, b1: c1 - delta, c0, c1, delta, sameEntity })
      lastDelta = delta
    }
  }
  return out
}

/** A chain's worth, compared in order: matched time, then time matched to the
 *  same entity, then the least displacement. */
type Score = [number, number, number]
const better = (a: Score, b: Score) => a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] > b[2]
const ZERO_SCORE: Score = [0, 0, 0]

/** The best chain of matches in order on both sides, none overlapping another
 *  on either — the alignment. A Fenwick tree over the current ends answers
 *  "the best chain ending before here" for each match in baseline order. */
function chain(matches: Match[]): Match[] {
  if (matches.length === 0) return []
  const byStart = [...matches].sort((a, b) => a.b0 - b.b0 || a.c0 - b.c0)
  const byEnd = [...byStart.keys()].sort((i, j) => byStart[i]!.b1 - byStart[j]!.b1)
  const ends = [...new Set(byStart.map(m => m.c1))].sort((a, b) => a - b)
  const rank = (c: number) => { let lo = 0, hi = ends.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (ends[mid]! <= c) lo = mid + 1; else hi = mid } return lo }
  const tree: { score: Score; at: number }[] = Array.from({ length: ends.length + 1 }, () => ({ score: ZERO_SCORE, at: -1 }))
  const put = (pos: number, score: Score, at: number) => { for (let i = pos; i < tree.length; i += i & -i) if (better(score, tree[i]!.score)) tree[i] = { score, at } }
  const best = (pos: number) => { let r = { score: ZERO_SCORE, at: -1 }; for (let i = pos; i > 0; i -= i & -i) if (better(tree[i]!.score, r.score)) r = tree[i]!; return r }
  const scores: Score[] = new Array(byStart.length)
  const prev: number[] = new Array(byStart.length).fill(-1)
  let added = 0
  for (let k = 0; k < byStart.length; k++) {
    const m = byStart[k]!
    // Every match ending (on the baseline side) before this one starts may
    // precede it; enter them, then ask for the best ending before its current
    // start.
    while (added < byEnd.length && byStart[byEnd[added]!]!.b1 <= m.b0) {
      const j = byEnd[added]!
      if (scores[j] !== undefined) put(rank(byStart[j]!.c1), scores[j]!, j)
      added += 1
    }
    const p = best(rank(m.c0))
    const len = m.b1 - m.b0
    scores[k] = [p.score[0] + len, p.score[1] + (m.sameEntity ? len : 0), p.score[2] - Math.abs(m.delta)]
    prev[k] = p.at
  }
  let top = 0
  for (let k = 1; k < scores.length; k++) if (better(scores[k]!, scores[top]!)) top = k
  const out: Match[] = []
  for (let k = top; k !== -1; k = prev[k]!) out.push(byStart[k]!)
  out.reverse()
  // Adjacent matches with one displacement are one stretch.
  const merged: Match[] = []
  for (const m of out) {
    const last = merged.at(-1)
    if (last && last.delta === m.delta && last.b1 === m.b0 && last.c1 === m.c0) merged[merged.length - 1] = { ...last, b1: m.b1, c1: m.c1, sameEntity: last.sameEntity && m.sameEntity }
    else merged.push(m)
  }
  return merged
}

// ── Ranges ────────────────────────────────────────────────────────────────────

/** Whether anything plays in `[t0, t1)` of `tl`. */
function plays(tl: Timeline, t0: number, t1: number): boolean {
  for (let i = firstEndingAfter(tl, t0); i < tl.slices.length && tl.slices[i]!.start < t1; i++) if (tl.slices[i]!.items.length > 0) return true
  return false
}

/** The stretches of `[t0, t1)` in which something plays, in order. */
function playing(tl: Timeline, t0: number, t1: number): [number, number][] {
  const out: [number, number][] = []
  for (let i = firstEndingAfter(tl, t0); i < tl.slices.length && tl.slices[i]!.start < t1; i++) {
    const sl = tl.slices[i]!
    if (sl.items.length === 0) continue
    const a = Math.max(t0, sl.start), e = Math.min(t1, sl.end)
    const last = out.at(-1)
    if (last && last[1] === a) last[1] = e
    else out.push([a, e])
  }
  return out
}

/** The playback-relevant entities playing in `[t0, t1)` of `c` on side `S`:
 *  layers, transitions, the role gains they play under, and what a Group
 *  shows there — the entities whose changes can make the stretch differ. */
function entitiesIn(S: Side, c: Composition, t0: number, t1: number, out: Set<EntityKey>, depth = 0): void {
  const tl = timelineOf(S.p, c)
  for (let i = firstEndingAfter(tl, t0); i < tl.slices.length && tl.slices[i]!.start < t1; i++) {
    const s = tl.slices[i]!
    for (const x of s.transitions) out.add(entityKey('Transition', x.tr.id))
    for (const x of s.items) {
      out.add(entityKey('Layer', x.layer.id))
      const p = x.layer.params
      if (p.kind === 'Audio') out.add(entityKey('AudioRole', p.role))
      if (p.kind === 'Motif') out.add(entityKey('Motif', p.motif_id))
      if (p.kind !== 'CompositionRef' || depth >= MAX_NESTING) continue
      const inner = S.p.compositions[p.composition]
      if (!inner) continue
      const a = Math.max(t0, s.start, x.layer.t_start_us), b = Math.min(t1, s.end, x.layer.t_end_us)
      if (b > a) entitiesIn(S, inner, instantAt(x.layer, a).src_us, instantAt(x.layer, b).src_us, out, depth + 1)
    }
  }
}

/** What a range's two sides hold against each other, layer by layer. */
interface Compared {
  /** The layers playing in the range that play the same there on both sides
   *  (`ChangedRange.same_ids`). */
  same: Set<EntityKey>
  /** Something the baseline plays there has no twin now. */
  lost: boolean
  /** Something that plays there now has no twin in the baseline. */
  gained: boolean
}

/** A range's two sides compared (`Compared`): aligned from the range's start
 *  or from its end, piece by piece, by the comparison the alignment itself
 *  uses, recursing into Groups (`CompositionRef`) that play on both sides. A
 *  layer that differs in any piece, or plays where the other side has nothing
 *  aligned to it, is a cause of the range; the rest only play through it — the
 *  left half of a clip split further on is listed by every range the clip
 *  plays in, and is a cause of none but the one holding the cut. A twin is
 *  found by what plays, never by which layer plays it, so a razor split
 *  changes nothing here. */
function sameHere(
  A: Side, tla: Timeline, b: number, b1: number,
  B: Side, tlb: Timeline, c: number, c1: number,
  depth = 0, seen = new Set<string>(), cause = new Set<string>(), sides = { lost: false, gained: false },
): Compared {
  const shifts = [...new Set([c - b, c1 - b1])]
  // Whether `x` (on `X`, over [t0, t1) of its slice `own`) has a twin on the
  // other side `Y` at some aligned time. `fwd`: X is the baseline. Twins pair
  // one to one: of several layers playing the same thing at once, as many
  // have a twin as the other side plays, so a copy laid over its original is
  // not hidden by it.
  const twinned = (X: Side, own: Slice, x: Item, t0: number, t1: number, Y: Side, tly: Timeline, y0: number, y1: number, fwd: boolean) => shifts.some(s0 => {
    const s = fwd ? s0 : -s0
    if (t0 + s < y0 || t1 + s > y1 || t1 + s > tly.end) return false
    const alike = own.items.filter(o => o !== x && o.key === x.key)
    for (let i = firstEndingAfter(tly, t0 + s); i < tly.slices.length && tly.slices[i]!.start < t1 + s; i++) {
      const sl = tly.slices[i]!
      const p0 = Math.max(t0 + s, sl.start), p1 = Math.min(t1 + s, sl.end)
      if (p1 <= p0) continue
      const d = p1 - p0
      const twins = sl.items.filter(y => fwd
        ? sameStart(X, x, p0 - s, Y, y, p0) && sameRest(X, x, p0 - s, Y, y, p0, d, 0)
        : sameStart(Y, y, p0, X, x, p0 - s) && sameRest(Y, y, p0, X, x, p0 - s, d, 0)).length
      if (twins === 0) return false
      if (alike.length === 0) continue
      const copies = 1 + alike.filter(o => sameStart(X, x, p0 - s, X, o, p0 - s) && sameRest(X, x, p0 - s, X, o, p0 - s, d, 0)).length
      if (twins < copies) return false
    }
    return true
  })
  // Mark every inner layer of a Group playing over [t0, t1) as a cause when
  // no matching placement of its composition aligns on the other side.
  const markInnerCause = (X: Side, comp: Composition, t0: number, t1: number, d: number) => {
    const tl = timelineOf(X.p, comp)
    for (let i = firstEndingAfter(tl, t0); i < tl.slices.length && tl.slices[i]!.start < t1; i++) {
      const sl = tl.slices[i]!
      const p0 = Math.max(t0, sl.start), p1 = Math.min(t1, sl.end)
      if (p1 <= p0) continue
      for (const it of sl.items) {
        seen.add(it.layer.id); cause.add(it.layer.id)
        if (it.layer.params.kind === 'CompositionRef' && d < MAX_NESTING) {
          const inner = X.p.compositions[it.layer.params.composition]
          const a = instantAt(it.layer, p0).src_us, e = instantAt(it.layer, p1).src_us
          if (inner && e > a) markInnerCause(X, inner, a, e, d + 1)
        }
      }
    }
  }
  const walk = (X: Side, tlx: Timeline, x0: number, x1: number, Y: Side, tly: Timeline, y0: number, y1: number, fwd: boolean) => {
    for (let i = firstEndingAfter(tlx, x0); i < tlx.slices.length && tlx.slices[i]!.start < x1; i++) {
      const sl = tlx.slices[i]!
      const t0 = Math.max(x0, sl.start), t1 = Math.min(x1, sl.end)
      if (t1 <= t0) continue
      for (const x of sl.items) {
        seen.add(x.layer.id)
        // A side already known to differ asks no more of a layer already a cause.
        const side = fwd ? 'lost' : 'gained'
        const alone = (!cause.has(x.layer.id) || !sides[side]) && !twinned(X, sl, x, t0, t1, Y, tly, y0, y1, fwd)
        if (alone) cause.add(x.layer.id)
        if (x.layer.params.kind !== 'CompositionRef' || depth >= MAX_NESTING) { if (alone) sides[side] = true; continue }
        const compId = x.layer.params.composition
        const innerX = X.p.compositions[compId], innerY = Y.p.compositions[compId]
        const ix0 = instantAt(x.layer, t0).src_us, ix1 = instantAt(x.layer, t1).src_us
        if (!innerX || ix1 <= ix0) continue
        // Pair with the same Group composition on the other side at an aligned shift.
        let paired = false
        if (innerY) {
          for (const s0 of shifts) {
            const s = fwd ? s0 : -s0
            if (t0 + s < y0 || t1 + s > y1 || t1 + s > tly.end) continue
            const ySlice = sliceAt(tly, t0 + s)
            const y = ySlice?.items.find(it => it.layer.params.kind === 'CompositionRef' && it.layer.params.composition === compId && it.layer.t_end_us >= t1 + s)
            if (!y) continue
            const iy0 = instantAt(y.layer, t0 + s).src_us, iy1 = instantAt(y.layer, t1 + s).src_us
            if (iy1 <= iy0) continue
            paired = true
            if (fwd) sameHere(X, timelineOf(X.p, innerX), ix0, ix1, Y, timelineOf(Y.p, innerY), iy0, iy1, depth + 1, seen, cause, sides)
            else sameHere(Y, timelineOf(Y.p, innerY), iy0, iy1, X, timelineOf(X.p, innerX), ix0, ix1, depth + 1, seen, cause, sides)
            break
          }
        }
        // A Group on both sides lost or gained what its inside did; one with
        // no Group to pair with is itself what the side lost or gained.
        if (!paired) { sides[side] = true; markInnerCause(X, innerX, ix0, ix1, depth + 1) }
      }
    }
  }
  walk(A, tla, b, b1, B, tlb, c, c1, true)
  walk(B, tlb, c, c1, A, tla, b, b1, false)
  const same = new Set<EntityKey>()
  if (depth === 0) for (const id of seen) if (!cause.has(id)) same.add(entityKey('Layer', id))
  return { same, ...sides }
}

// ── Sync ──────────────────────────────────────────────────────────────────────

/** Layers whose content is a stretch of source time: only their displacement
 *  says anything about sync (a title or a colour has no source to drift
 *  against the picture). */
const SYNCED_KINDS: ReadonlySet<Layer['params']['kind']> = new Set(['VideoClip', 'Audio', 'CompositionRef'])

/** What a modified stretch says about sync, before its range is joined with
 *  its neighbours. */
interface SyncFacts {
  /** As `ChangedRange.sync_offset_us`, `sound_lag_us`, `sound_role`,
   *  `sync_between` and `sync_bound`; absent unless two displacements differ. */
  offset?: number
  lag?: number
  role?: AudioRole
  between?: 'picture' | 'sound'
  bound?: true
  /** Every layer playing on either side is the same layer playing the same
   *  content with the same values elsewhere on the other side, and so is
   *  every transition — save content that plays nowhere now (`goneUntil`). */
  same: boolean
  /** Where baseline content that plays nowhere now stops, -Infinity when
   *  none: a hole the picture closed up over. Sync-only holds only while it
   *  lies at the range's onset, within the offset (`goneAtOnset`). */
  goneUntil: number
}

/** One composition's layers and transitions on each side, by id. */
interface Entities {
  before: ReadonlyMap<string, Layer>; now: ReadonlyMap<string, Layer>
  transitionsBefore: ReadonlyMap<string, Transition>; transitionsNow: ReadonlyMap<string, Transition>
  /** Layer id → the links holding it on either side. */
  links: ReadonlyMap<string, readonly string[]>
}

/** The layers and transitions playing in `[t0, t1)` of `tl`, by id. */
function playingIn(tl: Timeline, t0: number, t1: number): { items: Map<string, Item>; transitions: Map<string, Transition> } {
  const items = new Map<string, Item>(), transitions = new Map<string, Transition>()
  for (let i = firstEndingAfter(tl, t0); i < tl.slices.length && tl.slices[i]!.start < t1; i++) {
    const sl = tl.slices[i]!
    for (const x of sl.items) items.set(x.layer.id, x)
    for (const x of sl.transitions) transitions.set(x.tr.id, x.tr)
  }
  return { items, transitions }
}

/** The sync facts of a modified stretch, `[b, b1)` of `ca` on the baseline
 *  and `[c, c1)` of `cb` now. Each layer is followed by identity to where the
 *  other side plays its content: its displacement is how far that moved.
 *  Known edge: a razor split inside a desynced stretch makes a new layer, so
 *  the stretch is not sync-only, though its offset is still stated. Linear in
 *  the layers playing in the stretch; a Group is one layer, its content the
 *  Group's own time. */
function syncFacts(A: Side, ca: Composition, b: number, b1: number, B: Side, cb: Composition, c: number, c1: number, sides: Entities): SyncFacts {
  const { before, now } = sides
  const was = playingIn(timelineOf(A.p, ca), b, b1), is = playingIn(timelineOf(B.p, cb), c, c1)
  const deltas = new Map<string, Set<number>>()
  let same = true, goneUntil = -Infinity
  const samePlay = (bx: Item, bt: number, cx: Item, ct: number, d: number) =>
    sameStart(A, bx, bt, B, cx, ct) && sameRest(A, bx, bt, B, cx, ct, d, 0)
  /** `x` over `[s, e)` followed to `y` on side `T`; `sign` turns the gap
   *  between them into now minus baseline. */
  const follow = (x: Item, s: number, e: number, T: Side, y: Layer | undefined, sign: 1 | -1): 'gone' | 'same' | 'apart' => {
    if (!y) return 'gone'
    const twin = itemOf(T.p, y)
    const at = placeAt(twin, clockAt(x, s))
    if (at >= y.t_end_us || at + (e - s) <= y.t_start_us) return 'gone'
    if (SYNCED_KINDS.has(x.layer.params.kind)) {
      let ds = deltas.get(x.layer.id)
      if (!ds) deltas.set(x.layer.id, ds = new Set())
      ds.add(sign * (at - s))
    }
    if (at < y.t_start_us || at + (e - s) > y.t_end_us) return 'apart'
    // Baseline first, as the alignment compares.
    return (sign === 1 ? samePlay(x, s, twin, at, e - s) : samePlay(twin, at, x, s, e - s)) ? 'same' : 'apart'
  }
  for (const x of is.items.values()) {
    const s = Math.max(c, x.layer.t_start_us), e = Math.min(c1, x.layer.t_end_us)
    if (follow(x, s, e, A, before.get(x.layer.id), -1) !== 'same') same = false
  }
  for (const x of was.items.values()) {
    const s = Math.max(b, x.layer.t_start_us), e = Math.min(b1, x.layer.t_end_us)
    const r = follow(x, s, e, B, now.get(x.layer.id), 1)
    if (r === 'gone') goneUntil = Math.max(goneUntil, e)
    else if (r === 'apart') same = false
  }
  for (const tr of is.transitions.values()) if (!jsonEqual(tr, sides.transitionsBefore.get(tr.id))) same = false
  for (const tr of was.transitions.values()) {
    const twin = sides.transitionsNow.get(tr.id)
    if (twin !== undefined) { if (!jsonEqual(tr, twin)) same = false; continue }
    // A transition goes with a layer that went: part of the same hole.
    const w = now.has(tr.to_layer) && now.has(tr.from_layer) ? null : transitionWindow(tr, before)
    if (w) goneUntil = Math.max(goneUntil, Math.min(b1, w[1]))
    else same = false
  }
  const all = new Set<number>()
  for (const ds of deltas.values()) for (const d of ds) all.add(d)
  if (all.size < 2) return { same: false, goneUntil }
  const facts: SyncFacts = { offset: Math.max(...all) - Math.min(...all), same, goneUntil }
  const sound = new Set<number>(), picture = new Set<number>(), dialogue = new Set<number>(), roles = new Set<AudioRole>()
  const byLink = new Map<string, Set<number>>()
  for (const [id, ds] of deltas) {
    const p = (now.get(id) ?? before.get(id))!.params
    for (const d of ds) {
      (p.kind === 'Audio' ? sound : picture).add(d)
      if (p.kind === 'Audio' && p.role === 'dialogue') dialogue.add(d)
      for (const link of sides.links.get(id) ?? []) {
        let at = byLink.get(link)
        if (!at) byLink.set(link, at = new Set())
        at.add(d)
      }
    }
    if (p.kind === 'Audio') roles.add(p.role)
  }
  if (sound.size === 0) facts.between = 'picture'
  else if (picture.size === 0) facts.between = 'sound'
  if (sound.size === 1 && picture.size === 1) {
    facts.lag = [...sound][0]! - [...picture][0]!
    if (roles.size === 1) facts.role = [...roles][0]!
  }
  // Members of one link (as linked on either side) play apart, or dialogue
  // plays apart from picture: sync the edit was bound to keep.
  const dialogueApart = dialogue.size > 0 && picture.size > 0 && (dialogue.size > 1 || picture.size > 1 || !picture.has([...dialogue][0]!))
  if (dialogueApart || [...byLink.values()].some(ds => ds.size > 1)) facts.bound = true
  return facts
}

/** Whether content gone from the baseline lies at the onset of a range
 *  starting at `beforeStart`, within its offset — the hole the rest closed up
 *  over, which the range's start already marks. Gone content further in is a
 *  removal of its own, so the range is more than out of sync. */
const goneAtOnset = (f: SyncFacts, beforeStart: number) => f.goneUntil <= beforeStart + (f.offset ?? 0)

/** Whether two adjacent ranges state the same sync. */
function sameSync(a: ChangedRange, b: ChangedRange): boolean {
  return a.sync_offset_us === b.sync_offset_us && a.sound_lag_us === b.sound_lag_us && a.sound_role === b.sound_role
    && a.sync_between === b.sync_between && a.sync_bound === b.sync_bound && (a.only === 'sync') === (b.only === 'sync')
}

/** Which list each changed entity is on, and whether it plays: a
 *  composition counts only for a track reorder. */
export interface ChangeLists { unreviewed: readonly Change[]; user: readonly Change[] }

function listIndex(lists: ChangeLists): Map<EntityKey, 'review' | 'user'> {
  const out = new Map<EntityKey, 'review' | 'user'>()
  const add = (c: Change, source: 'review' | 'user') => {
    if (c.id.startsWith('Composition:') && !c.details.some(d => d.type === 'aspect' && d.aspect === 'placement')) return
    out.set(c.id, source)
  }
  for (const c of lists.unreviewed) add(c, 'review')
  for (const c of lists.user) add(c, 'user')
  return out
}

let unattributedWarned = false

/** Both sides, each medium whose hash one side still awaits taking the hash
 *  the other holds for it. The alignment pairs only slices of one
 *  `Slice.key`, which names such a medium by its id; a hash landing between
 *  the two sides is no change, as `sameStart` reads it. */
function settleHashes(a: Project, b: Project): [Project, Project] {
  return a.media_pool === b.media_pool ? [a, b] : [withHashesOf(a, b), withHashesOf(b, a)]
}
function withHashesOf(p: Project, from: Project): Project {
  let pool: Record<string, MediaItem> | null = null
  for (const [id, item] of Object.entries(p.media_pool)) {
    const hash = contentHash(from, id)
    if (hash === null || contentHash(p, id) !== null) continue
    (pool ??= { ...p.media_pool })[id] = { ...item, file_hash_blake3: hash }
  }
  return pool === null ? p : { ...p, media_pool: pool }
}

/** The changed ranges of every composition of `current` against `baseline`,
 *  in composition then time order. */
export function diffRanges(baseline: Project, current: Project, lists: ChangeLists): ChangedRange[] {
  if (baseline === current) return []
  ;[baseline, current] = settleHashes(baseline, current)
  const A = projectSide(baseline), B = projectSide(current)
  const index = listIndex(lists)
  // Project-wide layer lookup so `onlyOf` resolves inner Group layers too.
  const allLayersBefore = new Map<string, Layer>(), allLayersNow = new Map<string, Layer>()
  for (const c of Object.values(baseline.compositions)) for (const t of c.tracks) for (const l of t.layers) allLayersBefore.set(l.id, l)
  for (const c of Object.values(current.compositions)) for (const t of c.tracks) for (const l of t.layers) allLayersNow.set(l.id, l)
  const out: ChangedRange[] = []
  for (const cb of Object.values(current.compositions)) {
    const ca = baseline.compositions[cb.id]
    const tla = ca ? timelineOf(baseline, ca) : EMPTY_TIMELINE
    const tlb = timelineOf(current, cb)
    if (tla === tlb) continue
    const matches = ca ? chain(candidates(A, tla, B, tlb)) : []
    const layersBefore = new Map<string, Layer>(), layersNow = new Map<string, Layer>()
    if (ca) for (const t of ca.tracks) for (const l of t.layers) layersBefore.set(l.id, l)
    for (const t of cb.tracks) for (const l of t.layers) layersNow.set(l.id, l)
    const links = new Map<string, string[]>()
    for (const link of [...(ca?.links ?? []), ...cb.links]) for (const m of link.members) {
      const of = links.get(m)
      if (!of) links.set(m, [link.id])
      else if (!of.includes(link.id)) of.push(link.id)
    }
    const entities: Entities = {
      before: layersBefore, now: layersNow, links,
      transitionsBefore: new Map((ca?.transitions ?? []).map(tr => [tr.id, tr])), transitionsNow: new Map(cb.transitions.map(tr => [tr.id, tr])),
    }
    /** The facts behind each sync-only range, for judging a join. */
    const facts = new WeakMap<ChangedRange, SyncFacts>()
    let b = 0, c = 0
    const residual = (b1: number, c1: number) => {
      // Where nothing played, each stretch that plays now is its own
      // addition: silence between two new clips is no part of either.
      if (b1 - b > 0 && plays(tla, b, b1)) { emit(b, b1, c, c1); return }
      const islands = playing(tlb, c, c1)
      if (islands.length === 0) { emit(b, b1, c, c1); return }
      for (const [i0, i1] of islands) emit(b, b1, i0, i1)
    }
    // A residual as long on both sides moved nothing inside it: each piece
    // between slice edges is its own comparison, so a user's lift beside
    // the agent's change stays the user's, and pieces alike join again.
    const emit = (b: number, b1: number, c: number, c1: number) => {
      if (b1 - b <= 0 || b1 - b !== c1 - c) { const r = describe(b, b1, c, c1); if (r) out.push(r); return }
      const shift = c - b
      const cuts = new Set<number>([c, c1])
      for (const sl of tlb.slices) if (sl.start > c && sl.start < c1) cuts.add(sl.start)
      for (const sl of tla.slices) if (sl.start > b && sl.start < b1) cuts.add(sl.start + shift)
      const at = [...cuts].sort((x, y) => x - y)
      let held: ChangedRange | null = null
      for (let i = 0; i + 1 < at.length; i++) {
        const r = describe(at[i]! - shift, at[i + 1]! - shift, at[i]!, at[i + 1]!)
        if (r === null) { if (held) out.push(held); held = null; continue }
        const adjacent = held !== null && held.class === r.class && held.source === r.source && held.gap === r.gap && held.t_end_us === r.t_start_us
        // A piece judged sync-only from its own start is not, once its gone
        // content falls past the onset of the range it would join.
        const f = facts.get(r)
        if (adjacent && f && held!.only === 'sync' && !goneAtOnset(f, held!.before_start_us)) delete r.only
        if (adjacent && sameSync(held!, r)) {
          held = joined(held!, r)
        } else {
          if (held) out.push(held)
          held = r
        }
      }
      if (held) out.push(held)
    }
    const describe = (b: number, b1: number, c: number, c1: number): ChangedRange | null => {
      const lenB = b1 - b, lenC = c1 - c
      if (lenB <= 0 && lenC <= 0) return null
      const was = new Set<EntityKey>(), is = new Set<EntityKey>()
      if (ca && lenB > 0) entitiesIn(A, ca, b, b1, was)
      if (lenC > 0) entitiesIn(B, cb, c, c1, is)
      // A layer or transition counts where either side plays it. A shared
      // kind (a role's gain, a Motif's files) changes how a use of it plays,
      // so it counts only where both sides use it: a new use is the new
      // layer's change, whatever the shared one holds. A track reorder counts
      // only where tracks it reorders both play.
      const keys = new Set<EntityKey>()
      for (const k of was) if (!SHARED.test(k) || is.has(k)) keys.add(k)
      for (const k of is) if (!SHARED.test(k)) keys.add(k)
      if (ca && lenB > 0 && lenC > 0 && reorderedHere(ca, tla, b, b1, cb, tlb, c, c1)) keys.add(entityKey('Composition', cb.id))
      const review: EntityKey[] = [], user: EntityKey[] = []
      const sort = (from: Iterable<EntityKey>) => {
        for (const k of from) {
          const at = index.get(k)
          if (!at) continue
          ;(at === 'review' ? review : user).push(k)
        }
      }
      sort(keys)
      // Nothing plays in a gap: what changed its length is what moved an
      // edge — what follows it, as a gap closes or opens before the moved
      // content; else what precedes it, trimmed into it or out of it. Each
      // side's changed layers there, shared kinds aside.
      if (review.length === 0 && user.length === 0 && !plays(tla, b, b1) && !plays(tlb, c, c1)) {
        const edge = (side: 'after' | 'before') => {
          const out = new Set<EntityKey>()
          const at = (S: Side, comp: Composition | undefined, tl: Timeline, t0: number, t1: number) => {
            if (!comp) return
            if (side === 'after') {
              const sl = tl.slices[firstEndingAfter(tl, t1)]
              if (sl && sl.start >= t1) entitiesIn(S, comp, sl.start, sl.end, out)
            } else {
              const sl = tl.slices[firstEndingAfter(tl, t0 - 1)]
              if (sl && sl.end <= t0 && sl.end > t0 - 1) entitiesIn(S, comp, sl.start, sl.end, out)
            }
          }
          at(A, ca, tla, b, b1)
          at(B, cb, tlb, c, c1)
          return [...out].filter(k => !SHARED.test(k) && index.has(k))
        }
        const after = edge('after')
        sort(after.length > 0 ? after : edge('before'))
      }
      // A layer that plays the same through here makes nothing of it differ.
      // A cut point or a pure insertion has one side empty, so nothing in it
      // plays the same: every layer there is a cause, without a comparison.
      const here = lenB > 0 && lenC > 0 ? sameHere(A, tla, b, b1, B, tlb, c, c1) : null
      const sameIds = here === null ? [] : [...review, ...user].filter(k => here.same.has(k))
      const r = classify(tla, b, b1, tlb, c, c1)
      if (r === null) return null
      // Layers that moved apart make the stretch one fact about sync, read
      // before what each instant of it lost or gained.
      const sync = r.cls === 'modified' && ca ? syncFacts(A, ca, b, b1, B, cb, c, c1, entities) : null
      const cls = sync?.offset === undefined && here !== null && here.lost !== here.gained ? (here.lost ? 'removed' : 'added') : r.cls
      if (review.length === 0 && user.length === 0 && !unattributedWarned) {
        // The signature and the entity diff disagree on what plays: a bug in
        // one of them, never a range the user may skip.
        unattributedWarned = true
        console.warn('[review] a changed range has no entity change', cb.id, b, b1, c, c1)
      }
      const range: ChangedRange = {
        composition_id: cb.id, class: cls, t_start_us: c, t_end_us: c1, before_start_us: b, before_end_us: b1,
        source: review.length > 0 || user.length === 0 ? 'review' : 'user', change_ids: [...review, ...user],
        ...(r.gap ? { gap: true as const } : {}),
      }
      if (review.length > 0 && user.length > 0) range.includes_user = true
      if (sameIds.length > 0) range.same_ids = sameIds
      if (sync?.offset !== undefined) {
        range.sync_offset_us = sync.offset
        if (sync.lag !== undefined) range.sound_lag_us = sync.lag
        if (sync.role !== undefined) range.sound_role = sync.role
        if (sync.between !== undefined) range.sync_between = sync.between
        if (sync.bound) range.sync_bound = true
        if (sync.same && goneAtOnset(sync, b)) { range.only = 'sync'; facts.set(range, sync) }
      }
      // A gap plays neither: only its length changed.
      if (range.sync_offset_us === undefined && !range.gap) {
        // Read from what makes it differ: a layer playing the same through it
        // says nothing of whether picture or sound changed.
        const same = new Set<string>(range.same_ids ?? [])
        const only = onlyOf(range.change_ids.filter(k => !same.has(k)), allLayersBefore, allLayersNow)
        if (only) range.only = only
      }
      return range
    }
    for (const m of matches) { residual(m.b0, m.c0); b = m.b1; c = m.c1 }
    residual(Math.max(b, tla.end), Math.max(c, tlb.end))
  }
  return out
}

/** The shared kinds `entitiesIn` reports beside the layers. */
const SHARED = /^(AudioRole|Motif):/

/** Whether two tracks that play in the stretch, `[b0, b1)` of `ca` and
 *  `[c0, c1)` of `cb`, stack in another order now: where a reorder makes
 *  the picture differ. */
function reorderedHere(ca: Composition, tla: Timeline, b0: number, b1: number, cb: Composition, tlb: Timeline, c0: number, c1: number): boolean {
  const tracksOf = (c: Composition, tl: Timeline, t0: number, t1: number, out: Set<string>) => {
    const trackOf = new Map<string, string>()
    for (const t of c.tracks) for (const l of t.layers) trackOf.set(l.id, t.id)
    for (let i = firstEndingAfter(tl, t0); i < tl.slices.length && tl.slices[i]!.start < t1; i++) {
      for (const x of tl.slices[i]!.items) { const t = trackOf.get(x.layer.id); if (t) out.add(t) }
    }
  }
  const here = new Set<string>()
  tracksOf(ca, tla, b0, b1, here)
  tracksOf(cb, tlb, c0, c1, here)
  if (here.size < 2) return false
  return !trackOrderEqual(ca.tracks.map(t => t.id).filter(id => here.has(id)), cb.tracks.map(t => t.id).filter(id => here.has(id)))
}

/** Two adjacent ranges of one class, owner and sync (`sameSync`) as one. */
function joined(a: ChangedRange, b: ChangedRange): ChangedRange {
  const ids = [...new Set([...a.change_ids, ...b.change_ids])]
  const out: ChangedRange = { ...a, t_end_us: b.t_end_us, before_end_us: b.before_end_us, change_ids: ids }
  if (a.includes_user || b.includes_user) out.includes_user = true
  if (a.only !== b.only) delete out.only
  // The same only where every part that lists it plays it the same.
  const cause = new Set([...a.change_ids.filter(k => !a.same_ids?.includes(k)), ...b.change_ids.filter(k => !b.same_ids?.includes(k))])
  const same = ids.filter(k => !cause.has(k))
  if (same.length > 0) out.same_ids = same
  else delete out.same_ids
  return out
}

/** A residual stretch, `[b0, b1)` on the baseline and `[c0, c1)` now, as a
 *  changed range by which side plays anything — null when nothing about it
 *  changed (an equal gap). Where both sides play, what the stretch lost or
 *  gained decides between the classes (`Compared`): a music bed still plays
 *  under a lifted clip, and the stretch lost its picture all the same. */
function classify(tla: Timeline, b0: number, b1: number, tlb: Timeline, c0: number, c1: number): { cls: ChangeClass; gap?: true } | null {
  const lenB = b1 - b0, lenC = c1 - c0
  const hasB = lenB > 0 && plays(tla, b0, b1), hasC = lenC > 0 && plays(tlb, c0, c1)
  if (!hasB && !hasC) {
    // Silence on both sides: only its length can differ.
    if (lenB === lenC) return null
    return lenC < lenB ? { cls: 'removed', gap: true } : { cls: 'added', gap: true }
  }
  if (!hasC) return { cls: 'removed' }
  if (!hasB) return { cls: 'added' }
  return { cls: 'modified' }
}

/** Whether only audio or only picture plays differently: read from the kinds
 *  of the layers whose changes play there. */
function onlyOf(keys: readonly EntityKey[], before: ReadonlyMap<string, Layer>, now: ReadonlyMap<string, Layer>): 'audio' | 'picture' | undefined {
  let audio = false, picture = false
  for (const k of keys) {
    if (k.startsWith('AudioRole:')) { audio = true; continue }
    if (k.startsWith('Transition:') || k.startsWith('Composition:') || k.startsWith('Motif:')) { picture = true; continue }
    if (!k.startsWith('Layer:')) continue
    const id = k.slice('Layer:'.length)
    const l = now.get(id) ?? before.get(id)
    if (!l) continue
    if (l.params.kind === 'Audio') audio = true
    else picture = true
  }
  return audio && !picture ? 'audio' : picture && !audio ? 'picture' : undefined
}

/** The details of a change that only moves or splits what plays. */
const MOVES = new Set<string>(['length', 'time', 'trim', 'track', 'composition'])

/** `changes`, each that is a cause of no range in `ranges` (every timeline's)
 *  and only the structure an edit leaves marked `structural` (ADR 0195): a
 *  link; a layer, track or composition whose every detail moves, splits or
 *  sizes it — a split's pieces, a clip only displaced, a track or a Group's
 *  composition added or removed, a track reorder that stacks nothing
 *  differently. A name, a lock or an on/off switch is seen outside playback;
 *  a marker, media, a Motif or a role is never structure. */
export function markStructure(changes: readonly Change[], ranges: readonly ChangedRange[]): Change[] {
  const playing = new Set<string>(ranges.flatMap(r => rangeCauses(r)))
  return changes.map(c => {
    if (playing.has(c.id)) return c
    const kind = c.id.slice(0, c.id.indexOf(':'))
    const only = kind === 'Link' || ((kind === 'Layer' || kind === 'Track' || kind === 'Composition')
      && c.details.every(d => MOVES.has(d.type) || (d.type === 'aspect' && (d.aspect === 'placement' || d.aspect === 'timing'))))
    return only ? { ...c, structural: true } : c
  })
}

/** What the Review view lists of the user's own changes (ADR 0115): the
 *  ranges an agent's change plays in, whole — a user's change that plays
 *  there with it is listed there too — and of the user-only changes just
 *  those such a range names. A range only the user's edits make, and a
 *  user's change no listed range names, need no review; History has them. */
export function reviewListing(ranges: readonly ChangedRange[], user: readonly Change[]): { ranges: ChangedRange[]; user: Change[] } {
  const listed = ranges.filter(r => r.source === 'review')
  const named = new Set<string>(listed.flatMap(r => r.change_ids))
  return { ranges: listed, user: user.filter(c => named.has(c.id)) }
}

// ── Mapping an earlier alignment onto now ─────────────────────────────────────

/** Ranges computed between two earlier snapshots (an activity's own), placed
 *  on the current timeline: each end goes where the content it bounds plays
 *  now, or to the edge of what replaced it. A range of a composition gone
 *  since is dropped. */
export function placeRanges(ranges: readonly ChangedRange[], then: Project, current: Project): ChangedRange[] {
  if (then === current || ranges.length === 0) return [...ranges]
  ;[then, current] = settleHashes(then, current)
  const A = projectSide(then), B = projectSide(current)
  const maps = new Map<string, Match[] | null>()
  const mapOf = (id: string): Match[] | null => {
    if (!maps.has(id)) {
      const ca = then.compositions[id], cb = current.compositions[id]
      maps.set(id, ca && cb ? chain(candidates(A, timelineOf(then, ca), B, timelineOf(current, cb))) : null)
    }
    return maps.get(id)!
  }
  const place = (ms: readonly Match[], t: number, side: 'start' | 'end'): number => {
    let c = 0
    for (const m of ms) {
      if (t < m.b0) return side === 'start' ? c : m.c0
      if (t < m.b1 || (side === 'end' && t === m.b1)) return t + m.delta
      c = m.c1
    }
    return c
  }
  const out: ChangedRange[] = []
  for (const r of ranges) {
    const ms = mapOf(r.composition_id)
    if (ms === null) continue
    const s = place(ms, r.t_start_us, 'start')
    const e = r.t_end_us === r.t_start_us ? s : Math.max(s, place(ms, r.t_end_us, 'end'))
    out.push({ ...r, t_start_us: s, t_end_us: e })
  }
  return out
}
