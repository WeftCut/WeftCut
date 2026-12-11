// PROTOTYPE (proto/review-ranges): what the user did with each changed range
// while reviewing: watched it (✓), or opened a tack from it (✎). Both are
// runtime-only, as tacks are.
//
// A seen mark holds the range as it was when marked and counts only while
// the range on screen is that same range: same place on both sides, same
// changes. The agent editing it again gives a different range, so the mark
// stops counting. Throwaway stand-in: the product version would record the
// range's content signature in main (ADR 0117), as a tack does, so an edit
// of a value inside the same clips also clears it.
import { create } from 'zustand'
import type { ChangedRange } from '../../shared/review'
import { previewAudioEngine } from '../render/audio/previewAudioSession'
import { previewLocalUs, rootUsOf } from '../state/playheadProjection'
import { playRootSpan } from '../state/navigation'
import { rangePlaySpan } from './rangeWalk'
import { resolveRange, selectRange } from './reviewFocus'

interface RangeReviewState {
  /** The baseline revision the marks are about; a new baseline drops them. */
  baseline: number | null
  seen: ChangedRange[]
  /** Tack id → the range it was opened from. */
  tacks: ReadonlyMap<string, ChangedRange>
}

export const useRangeReview = create<RangeReviewState>(() => ({ baseline: null, seen: [], tacks: new Map() }))

const sameRange = (a: ChangedRange, b: ChangedRange) =>
  a.composition_id === b.composition_id && a.t_start_us === b.t_start_us && a.t_end_us === b.t_end_us &&
  a.before_start_us === b.before_start_us && a.before_end_us === b.before_end_us &&
  a.change_ids.length === b.change_ids.length && a.change_ids.every(id => b.change_ids.includes(id))

/** Follow the Review baseline: approving makes every mark moot. */
export function syncRangeReviewBaseline(baseline: number | null): void {
  if (useRangeReview.getState().baseline !== baseline) useRangeReview.setState({ baseline, seen: [] })
}

export function isRangeSeen(r: ChangedRange, seen: readonly ChangedRange[]): boolean {
  return seen.some(s => sameRange(s, r))
}

export function setRangeSeen(r: ChangedRange, on: boolean): void {
  const seen = useRangeReview.getState().seen.filter(s => !sameRange(s, r))
  useRangeReview.setState({ seen: on ? [...seen, r] : seen })
}

/** Remember that tack `id` was opened from range `r`. */
export function linkTackToRange(id: string, r: ChangedRange): void {
  useRangeReview.setState(s => ({ tacks: new Map(s.tacks).set(id, r) }))
}

/** The tacks opened from range `r`, found among `ranges` (the timeline's
 *  ranges now) by the same rule a focused range is found again by. */
export function tacksOfRange(r: ChangedRange, ranges: readonly ChangedRange[], tacks: ReadonlyMap<string, ChangedRange>): string[] {
  const out: string[] = []
  for (const [id, from] of tacks) {
    const now = resolveRange(from, ranges)
    if (now !== null && sameRange(now, r)) out.push(id)
  }
  return out
}

let watching: (() => void) | null = null

/** Focus and play range `r` as Play does; a play that runs to its end marks
 *  it seen. Any other stop (pause, seek) leaves the mark as it was. */
export function playSpot(r: ChangedRange): void {
  selectRange(r, null, false)
  const span = rangePlaySpan(r)
  const from = rootUsOf(r.composition_id, span.fromUs)
  const stop = rootUsOf(r.composition_id, span.stopUs)
  if (from === null || stop === null) return
  watching?.()
  playRootSpan(from, stop)
  const engine = previewAudioEngine()
  const end = previewLocalUs(stop)
  const off = engine.onStateChange(state => {
    if (state.requestedPlaying) return
    off(); watching = null
    // A frame's slack: the transport parks on the frame before its bound.
    if (engine.positionUs() >= end - 50_000) setRangeSeen(r, true)
  })
  watching = off
}
