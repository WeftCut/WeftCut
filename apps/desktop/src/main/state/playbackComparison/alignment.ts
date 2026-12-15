import { clockAt, firstEndingAfter, placeAt, samePiece, type Side, type Slice, type Timeline } from './signature'

/** A stretch that plays the same on both sides, `delta` later now. */
export interface Match {
  b0: number; b1: number
  c0: number; c1: number
  delta: number
  /** Every item on both sides is the same entity: a tie between equal content
   *  prefers the match that keeps identity. */
  sameEntity: boolean
}

/** Align on a source clock when available: a static backdrop says nothing
 *  about which part of a video or a music bed plays over it. */
const clockItem = (s: Slice) => s.items.find(x => x.timed) ?? s.items[0]!
function contentSpan(sl: Slice): [number, number] {
  const x = clockItem(sl)
  return [clockAt(x, sl.start).src_us, clockAt(x, sl.end).src_us]
}

/** Baseline slices that play the same things, by where in their clock item's
 *  content they sit, for finding the ones a current slice overlaps. */
interface Bucket { slices: Slice[]; spans: [number, number][]; longest: number }

/** Every pair of slices that could play the same, verified. A pair is only
 *  tried when both play the same things and their clock items' content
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

const sameIds = (a: Slice, b: Slice) => a.items.length === b.items.length && a.items.every((x, i) => x.layer.id === b.items[i]!.layer.id)

/** A pure insertion or removal can retain every playing slice on the
 *  shorter side at its own layer offsets. That already attains both the
 *  duration and identity bounds, even for a long run of identical shots. */
function intact(A: Side, a: Timeline, B: Side, b: Timeline): Match[] | null {
  const forward = a.slices.length <= b.slices.length
  const source = forward ? a.slices : b.slices, target = forward ? b.slices : a.slices
  const matches: Match[] = []
  let i = 0
  for (const s of source) {
    if (!s.items.length) continue
    let found = false
    while (i < target.length) {
      const t = target[i++]!
      if (s.key !== t.key || !sameIds(s, t) || s.end - s.start !== t.end - t.start) continue
      if (!s.items.every((x, k) => s.start - x.layer.t_start_us === t.start - t.items[k]!.layer.t_start_us)) continue
      const before = forward ? s : t, now = forward ? t : s
      if (!samePiece(A, before, before.start, B, now, now.start, s.end - s.start, 0)) return null
      matches.push({ b0: before.start, b1: before.end, c0: now.start, c1: now.end, delta: now.start - before.start, sameEntity: true })
      found = true
      break
    }
    if (!found) return null
  }
  return matches
}

function candidates(A: Side, tla: Timeline, B: Side, tlb: Timeline): Match[] {
  const byKey = bucketsOf(tla)
  const out: Match[] = []
  // Only peel identical ends. A whole match inside the residual can still
  // displace a longer chain when the same material occurs more than once.
  const fixed = (bs: Slice, cs: Slice) => {
    if (bs.start !== cs.start || bs.end !== cs.end || bs.key !== cs.key || !sameIds(bs, cs)
      || !samePiece(A, bs, bs.start, B, cs, cs.start, cs.end - cs.start, 0)) return false
    if (cs.key !== '') out.push({ b0: bs.start, b1: bs.end, c0: cs.start, c1: cs.end, delta: 0, sameEntity: true })
    return true
  }
  let first = 0, bEnd = tla.slices.length, cEnd = tlb.slices.length
  while (first < bEnd && first < cEnd && fixed(tla.slices[first]!, tlb.slices[first]!)) first++
  while (first < bEnd && first < cEnd && fixed(tla.slices[bEnd - 1]!, tlb.slices[cEnd - 1]!)) { bEnd--; cEnd-- }
  const low = tla.slices[first]?.start ?? tla.end, high = tla.slices[bEnd]?.start ?? tla.end
  for (let j = first; j < cEnd; j++) {
    const cs = tlb.slices[j]!
    if (cs.key === '') continue
    const offer = (bs: Slice, delta: number) => {
      if (bs.start < low || bs.end > high || bs.key !== cs.key) return
      const c0 = Math.max(bs.start + delta, cs.start), c1 = Math.min(bs.end + delta, cs.end)
      if (c1 <= c0 || !samePiece(A, bs, c0 - delta, B, cs, c0, c1 - c0, 0)) return
      out.push({ b0: c0 - delta, b1: c1 - delta, c0, c1, delta, sameEntity: sameIds(bs, cs) })
    }
    // Every baseline slice that plays the same over part of `cs` at `delta`.
    const along = (delta: number) => {
      for (let i = firstEndingAfter(tla, cs.start - delta); i < tla.slices.length && tla.slices[i]!.start < cs.end - delta; i++) {
        offer(tla.slices[i]!, delta)
      }
    }
    const bucket = byKey.get(cs.key)
    if (!bucket) continue
    const y = clockItem(cs)
    const tried = new Set<number>()
    const tryShift = (delta: number) => {
      if (!tried.has(delta)) { tried.add(delta); along(delta) }
    }
    if (!y.timed) tryShift(0)
    const [from, to] = contentSpan(cs)
    // The first baseline span that could still reach `from`.
    let lo = 0, hi = bucket.spans.length
    const floor = from - bucket.longest
    while (lo < hi) { const mid = (lo + hi) >> 1; if (bucket.spans[mid]![0] < floor) lo = mid + 1; else hi = mid }
    for (let i = lo; i < bucket.spans.length && bucket.spans[i]![0] < Math.max(to, from + 1); i++) {
      const [s0, s1] = bucket.spans[i]!
      if (s1 <= from && !(s0 === s1 && s0 === from)) continue
      const bs = bucket.slices[i]!
      if (bs.start < low || bs.end > high) continue
      const x = clockItem(bs)
      if (!y.timed) {
        tryShift(y.layer.t_start_us - x.layer.t_start_us)
        tryShift(y.layer.t_end_us - x.layer.t_end_us)
      } else offer(bs, cs.start - placeAt(x, clockAt(y, cs.start)))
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
  return out.reverse()
}

function merge(out: Match[]): Match[] {
  const merged: Match[] = []
  for (const m of out) {
    const last = merged.at(-1)
    if (last && last.delta === m.delta && last.b1 === m.b0 && last.c1 === m.c0) merged[merged.length - 1] = { ...last, b1: m.b1, c1: m.c1, sameEntity: last.sameEntity && m.sameEntity }
    else merged.push(m)
  }
  return merged
}

export function align(A: Side, before: Timeline, B: Side, current: Timeline): Match[] {
  return merge(intact(A, before, B, current) ?? chain(candidates(A, before, B, current)))
}
