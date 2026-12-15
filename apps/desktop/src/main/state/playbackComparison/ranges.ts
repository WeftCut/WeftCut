// Turn gaps in the playback alignment into attributed ranges (ADR 0169).
import { align, type Match } from './alignment'
import { follow, goneAtOnset, syncFacts, type Entities, type SyncFacts } from './sync'
import type { Change, ChangeClass, ChangedRange, EntityKey } from '../../../shared/review'
import { entityKey, rangeCauses } from '../../../shared/review'
import type { Composition, Project } from '../model'
import {
  EMPTY_TIMELINE, MAX_NESTING, firstEndingAfter, instantAt, projectSide, sameLayer,
  settleHashes, sliceAt, timelineOf, type Item, type Slice, type Timeline,
} from './signature'
import { Sources, flagFilmCoverage } from './sources'

/** One side of the comparison: a project and its compositions' timelines. */
type Side = ReturnType<typeof projectSide>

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
  depth = 0, seen = new Set<string>(), cause = new Set<string>(), sides = { lost: false, gained: false }, visited = new Set<string>(),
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
        ? sameLayer(X, x, p0 - s, Y, y, p0, d)
        : sameLayer(Y, y, p0, X, x, p0 - s, d)).length
      if (twins === 0) return false
      if (alike.length === 0) continue
      const copies = 1 + alike.filter(o => sameLayer(X, x, p0 - s, X, o, p0 - s, d)).length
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
            // Both directions visit the same pair. Compare each distinct
            // pair of windows once, even for repeated Group placements.
            const [a0, a1, b0, b1] = fwd ? [ix0, ix1, iy0, iy1] : [iy0, iy1, ix0, ix1]
            const key = `${compId}:${a0}:${a1}:${b0}:${b1}`
            if (!visited.has(key)) {
              visited.add(key)
              sameHere(A, A.timeline(compId)!, a0, a1, B, B.timeline(compId)!, b0, b1, depth + 1, seen, cause, sides, visited)
            }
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

/** Whether two ranges state the same displacements: one desynced stretch,
 *  whatever else plays differently in parts of it. */
function sameOffsets(a: ChangedRange, b: ChangedRange): boolean {
  return a.sync_offset_us === b.sync_offset_us && a.sound_lag_us === b.sound_lag_us && a.sound_role === b.sound_role
    && a.sync_between === b.sync_between && a.sync_bound === b.sync_bound
}

/** Whether two adjacent ranges state the same sync. */
function sameSync(a: ChangedRange, b: ChangedRange): boolean {
  return sameOffsets(a, b) && (a.only === 'sync') === (b.only === 'sync')
}

/** The changed entities a range may list: a composition counts only for a
 *  track reorder. */
function listable(changes: readonly Change[]): Set<EntityKey> {
  const out = new Set<EntityKey>()
  for (const c of changes) {
    if (c.id.startsWith('Composition:') && !c.details.some(d => d.type === 'aspect' && d.aspect === 'placement')) continue
    out.add(c.id)
  }
  return out
}

let unattributedWarned = false

/** The changed ranges of every composition of `current` against `baseline`,
 *  in composition then time order. `changes`: the entity diff of the same
 *  two, whose changes the ranges list. */
export function diffRanges(baseline: Project, current: Project, changes: readonly Change[]): ChangedRange[] {
  if (baseline === current) return []
  ;[baseline, current] = settleHashes(baseline, current)
  const A = projectSide(baseline), B = projectSide(current)
  const index = listable(changes)
  const before = new Sources(baseline, current, index), now = new Sources(current, baseline, index)
  const out: ChangedRange[] = []
  for (const cb of Object.values(current.compositions)) {
    const ca = baseline.compositions[cb.id]
    const tla = ca ? timelineOf(baseline, ca) : EMPTY_TIMELINE
    const tlb = timelineOf(current, cb)
    if (tla === tlb) continue
    const matches = ca ? align(A, tla, B, tlb) : []
    const links = new Map<string, string[]>()
    for (const link of [...(ca?.links ?? []), ...cb.links]) for (const m of link.members) {
      const of = links.get(m)
      if (!of) links.set(m, [link.id])
      else if (!of.includes(link.id)) of.push(link.id)
    }
    const entities: Entities = { before: before.layers, now: now.layers, links }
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
    // between slice edges, and between the edges of what content went where,
    // is its own comparison, so a lift beside a recolour stays a removal, and
    // pieces alike join again.
    const emit = (b: number, b1: number, c: number, c1: number) => {
      if (b1 - b <= 0 || b1 - b !== c1 - c) { const r = describe(b, b1, c, c1); if (r) out.push(r); return }
      const shift = c - b
      const cuts = new Set<number>([c, c1])
      const addCuts = (tl: Timeline, lo: number, hi: number, delta: number) => {
        for (let i = firstEndingAfter(tl, lo); i < tl.slices.length && tl.slices[i]!.end < hi; i++) cuts.add(tl.slices[i]!.end + delta)
      }
      addCuts(tlb, c, c1, 0)
      addCuts(tla, b, b1, shift)
      // And where the layer answering for a stretch of content changes or
      // none does: the cuts content makes, wherever a layer was razor split.
      const followed = follow(A, tla, b, b1, B, tlb, c, c1)
      for (const f of followed.fromNow) for (const t of f.edges) if (t > c && t < c1) cuts.add(t)
      for (const f of followed.fromBefore) for (const t of f.edges) if (t > b && t < b1) cuts.add(t + shift)
      const at = [...cuts].sort((x, y) => x - y)
      const run: ChangedRange[] = []
      const flush = () => {
        if (run.length) out.push(joined(run))
        run.length = 0
      }
      // The piece before, and where the desynced stretch it is part of began.
      let last: ChangedRange | null = null, onset = 0
      for (let i = 0; i + 1 < at.length; i++) {
        const r = describe(at[i]! - shift, at[i + 1]! - shift, at[i]!, at[i + 1]!)
        if (r === null) { flush(); last = null; continue }
        // A piece judged sync-only from its own start is not, once its gone
        // content falls past the onset of the desynced stretch it lies in:
        // the hole is at that stretch's start, wherever its pieces are cut.
        if (last === null || !sameOffsets(last, r)) onset = r.before_start_us
        const f = facts.get(r)
        if (f && !goneAtOnset(f, onset)) delete r.only
        last = r
        const prev = run.at(-1)
        if (prev && (prev.class !== r.class || prev.gap !== r.gap || prev.t_end_us !== r.t_start_us || !sameSync(prev, r))) flush()
        run.push(r)
      }
      flush()
    }
    const describe = (b: number, b1: number, c: number, c1: number): ChangedRange | null => {
      const lenB = b1 - b, lenC = c1 - c
      if (lenB <= 0 && lenC <= 0) return null
      const was = new Set<EntityKey>(), is = new Set<EntityKey>()
      const film = cb.id === current.root_id
      if (ca && lenB > 0) before.collect(ca, b, b1, was, film)
      if (lenC > 0) now.collect(cb, c, c1, is, film)
      // A layer or transition counts where either side plays it. A shared
      // kind (a role's gain, a Motif's files) changes how a use of it plays,
      // so it counts only where both sides use it: a new use is the new
      // layer's change, whatever the shared one holds. A track reorder counts
      // only where tracks it reorders both play.
      const keys = new Set<EntityKey>()
      for (const k of was) if (!SHARED.test(k) || is.has(k)) keys.add(k)
      for (const k of is) if (!SHARED.test(k)) keys.add(k)
      const ids: EntityKey[] = []
      const list = (from: Iterable<EntityKey>) => { for (const k of from) if (index.has(k)) ids.push(k) }
      list(keys)
      // An unchanged occurrence can be left unmatched when a longer run
      // moves across it. Attribute the displacement to that run's edits.
      if (!ids.length && ca && (was.size || is.size)) {
        const crossed = new Set<EntityKey>()
        for (const m of matches) {
          if (m.delta === 0) continue
          const lo = Math.min(b, c), hi = Math.max(b1, c1)
          if (Math.max(m.b1, m.c1) <= lo || Math.min(m.b0, m.c0) >= hi) continue
          const from = Math.max(m.b0, lo - Math.max(0, m.delta))
          const to = Math.min(m.b1, hi - Math.min(0, m.delta))
          before.collect(ca, from, to, crossed)
          now.collect(cb, from + m.delta, to + m.delta, crossed)
        }
        list([...crossed].filter(k => k.startsWith('Layer:')))
      }
      // Nothing plays in a gap: what changed its length is what moved an
      // edge — what follows it, as a gap closes or opens before the moved
      // content; else what precedes it, trimmed into it or out of it. Each
      // side's changed layers there, shared kinds aside.
      if (ids.length === 0 && !plays(tla, b, b1) && !plays(tlb, c, c1)) {
        const edge = (side: 'after' | 'before') => {
          const out = new Set<EntityKey>()
          const at = (sources: Sources, comp: Composition | undefined, tl: Timeline, t0: number, t1: number) => {
            if (!comp) return
            if (side === 'after') {
              const sl = tl.slices[firstEndingAfter(tl, t1)]
              if (sl && sl.start >= t1) sources.collect(comp, sl.start, sl.end, out)
            } else {
              const sl = tl.slices[firstEndingAfter(tl, t0 - 1)]
              if (sl && sl.end <= t0 && sl.end > t0 - 1) sources.collect(comp, sl.start, sl.end, out)
            }
          }
          at(before, ca, tla, b, b1)
          at(now, cb, tlb, c, c1)
          return [...out].filter(k => !SHARED.test(k) && index.has(k))
        }
        const after = edge('after')
        list(after.length > 0 ? after : edge('before'))
      }
      // A layer that plays the same through here makes nothing of it differ.
      // A cut point or a pure insertion has one side empty, so nothing in it
      // plays the same: every layer there is a cause, without a comparison.
      const here = lenB > 0 && lenC > 0 ? sameHere(A, tla, b, b1, B, tlb, c, c1) : null
      const sameIds = here === null ? [] : ids.filter(k => here.same.has(k))
      const r = classify(tla, b, b1, tlb, c, c1)
      if (r === null) return null
      // Layers that moved apart make the stretch one fact about sync, read
      // before what each instant of it lost or gained.
      const sync = r.cls === 'modified' && ca ? syncFacts(A, tla, b, b1, B, tlb, c, c1, entities) : null
      const cls = sync?.offset === undefined && here !== null && here.lost !== here.gained ? (here.lost ? 'removed' : 'added') : r.cls
      if (ids.length === 0 && !unattributedWarned) {
        // The signature and the entity diff disagree on what plays: a bug in
        // one of them, never a range the user may skip.
        unattributedWarned = true
        console.warn('[review] a changed range has no entity change', cb.id, b, b1, c, c1)
      }
      const range: ChangedRange = {
        composition_id: cb.id, class: cls, t_start_us: c, t_end_us: c1, before_start_us: b, before_end_us: b1,
        change_ids: ids,
        ...(r.gap ? { gap: true as const } : {}),
      }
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
        const only = onlyOf(range.change_ids.filter(k => !same.has(k)), before, now)
        if (only) range.only = only
      }
      return range
    }
    for (const m of matches) { residual(m.b0, m.c0); b = m.b1; c = m.c1 }
    residual(Math.max(b, tla.end), Math.max(c, tlb.end))
  }
  flagFilmCoverage(out, current.root_id, before, now)
  return out
}

const SHARED = /^(AudioRole|Motif|Composition):/

/** Union each run once. A layer is a cause if any piece says it is. */
function joined(run: readonly ChangedRange[]): ChangedRange {
  const first = run[0]!, last = run.at(-1)!
  if (first === last) return first
  const ids = new Set<EntityKey>(), causes = new Set<EntityKey>()
  for (const piece of run) {
    const same = new Set(piece.same_ids)
    for (const id of piece.change_ids) {
      ids.add(id)
      if (!same.has(id)) causes.add(id)
    }
  }
  const out = { ...first, t_end_us: last.t_end_us, before_end_us: last.before_end_us, change_ids: [...ids] }
  if (run.some(r => r.only !== first.only)) delete out.only
  const same = out.change_ids.filter(id => !causes.has(id))
  if (same.length) out.same_ids = same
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
function onlyOf(keys: readonly EntityKey[], before: Sources, now: Sources): 'audio' | 'picture' | undefined {
  let audio = false, picture = false
  for (const k of keys) {
    if (k.startsWith('AudioRole:')) { audio = true; continue }
    if (k.startsWith('Composition:') || k.startsWith('Motif:')) { picture = true; continue }
    const l = now.input(k) ?? before.input(k)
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
      maps.set(id, ca && cb ? align(A, timelineOf(then, ca), B, timelineOf(current, cb)) : null)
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
