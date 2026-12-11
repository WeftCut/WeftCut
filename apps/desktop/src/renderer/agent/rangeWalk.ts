// Walking and playing the changed ranges (ADR 0169): the keyboard's way
// through "where should I watch again". Both read the ranges of the
// timeline on screen (`shownTimelineId`: the editor's focused timeline, the
// film in the agent view), in the list its bands paint — the Review view's, or a selected call's — so a key
// walks what the user sees.
//
// A walk is an explicit move, so unlike a focus it seeks: it parks the
// playhead on the range and focuses it. A play runs the range with a little
// of the film either side and stops, by the transport's own bound
// (`playRootSpan`), which any later transport action drops. A play of a
// Review range that runs to that bound marks it confirmed (ADR 0195); a pause
// or a seek on the way leaves it as it was.
import type { ChangedRange } from '../../shared/review'
import { displayedFrameStartUs } from '../frames'
import { shownTimelineId } from '../state/compositionAnchorStore'
import { playheadClockUs, rootUsOf } from '../state/playheadProjection'
import { useProjectStore } from '../state/projectStore'
import { playRootSpan, seekToClamped } from '../state/navigation'
import { usePlaybackStore } from '../state/playbackStore'
import { playheadTimeUs } from '../state/playheadStore'
import { compositionChangeRanges, markRangeSeen, rangesShowUser, selectHighlight, useReview } from './reviewStore'
import { rangeKey, selectRange, useReviewFocus } from './reviewFocus'
import i18n from '../i18n'
import type { CommandOutcome } from '../shortcuts/useShortcuts'
import type { Translate } from './changeWords'
import { rangeLine } from './rangeWords'

/** How much of the film a play shows before a range and after it: enough
 *  to hear what leads in and to see it settle. */
export const PLAY_LEAD_IN_US = 1_000_000
export const PLAY_TAIL_US = 500_000
/** A cut point has no length of its own: a play shows this much either side
 *  of the cut, so both the outgoing and the incoming material are heard. */
export const PLAY_CUT_SIDE_US = 2_000_000

const byTime = (a: ChangedRange, b: ChangedRange) => a.t_start_us - b.t_start_us || a.t_end_us - b.t_end_us

/** The ranges a walk steps through: the timeline on screen's, as its bands
 *  paint them, in time order. */
export function walkableRanges(): ChangedRange[] {
  const s = useReview.getState()
  const marks = compositionChangeRanges(selectHighlight(s).ranges, shownTimelineId(), rangesShowUser(s))
  return marks.map(m => m.range).sort(byTime)
}

/** Whether there is a range to walk to or play. */
export function hasChangedRanges(): boolean {
  return useReviewFocus.getState().focus?.kind === 'range' || walkableRanges().length > 0
}

/** The range one step `dir` from `from` among `ranges` (time order), or null
 *  past the end — no wrap, as the marker walk: the dead key is the end.
 *
 *  From a range in the list, its neighbour. From the playhead, the nearest
 *  range starting in a later or an earlier frame (`frameOf`); one starting in
 *  the frame on screen is behind in both directions, so a walk never lands
 *  where it already is. */
export function nextRange(
  ranges: readonly ChangedRange[],
  from: { range: ChangedRange } | { playheadUs: number },
  dir: 1 | -1,
  frameOf: (us: number) => number = (us) => us,
): ChangedRange | null {
  if ('range' in from) {
    const key = rangeKey(from.range)
    const i = ranges.findIndex(r => rangeKey(r) === key)
    if (i >= 0) return ranges[i + dir] ?? null
    return nextRange(ranges, { playheadUs: from.range.t_start_us }, dir, frameOf)
  }
  const at = frameOf(from.playheadUs)
  if (dir === 1) return ranges.find(r => frameOf(r.t_start_us) > at) ?? null
  let best: ChangedRange | null = null
  for (const r of ranges) if (frameOf(r.t_start_us) < at) best = r
  return best
}

/** Walk to the previous or next changed range: park the playhead on its
 *  start (a cut point: on the cut) and focus it. From the focused range when
 *  it is on this timeline, else from the playhead.
 *
 *  It answers with the status line's words, as a walk usually runs with the
 *  panel closed: which range it landed on and what it is, or that there is
 *  none further that way. Never opens the panel nor turns its tab. */
export function walkChangedRange(dir: 1 | -1): CommandOutcome | undefined {
  const id = shownTimelineId()
  const comp = id === null ? undefined : useProjectStore.getState().summary?.compositions[id]
  if (id === null || comp === undefined) return undefined
  const { focus, range } = useReviewFocus.getState()
  const from = focus?.kind === 'range' && range !== null && range.composition_id === id ? { range } : { playheadUs: playheadClockUs(id) }
  const ranges = walkableRanges()
  const next = nextRange(ranges, from, dir, (us) => displayedFrameStartUs(us, comp.fps_num, comp.fps_den))
  if (next === null) {
    if (ranges.length === 0) return undefined
    const key = dir === 1 ? 'log.changed_range_last' : 'log.changed_range_first'
    return { message: dir === 1 ? 'No later changed range' : 'No earlier changed range', i18n_key: key }
  }
  // Seek first: the focus's reveal then scrolls to the range the playhead is on.
  // The panel keeps its tab: the status line is the walk's answer.
  seekToClamped(rootUsOf(id, next.t_start_us) ?? next.t_start_us)
  selectRange(next, null, false)
  const index = ranges.findIndex(r => rangeKey(r) === rangeKey(next)) + 1
  const line = rangeLine(next, i18n.t.bind(i18n) as unknown as Translate)
  return {
    message: `Changed range ${index} of ${ranges.length}`,
    i18n_key: 'log.changed_range_at',
    i18n_args: { index, count: ranges.length, line },
  }
}

/** What a play of `r` runs, on its composition's clock: from a lead-in before
 *  it (never before 0) to a tail after it, exclusive; a cut point, the same
 *  stretch either side of the cut. */
export function rangePlaySpan(r: ChangedRange): { fromUs: number; stopUs: number } {
  if (r.t_end_us <= r.t_start_us) return { fromUs: Math.max(0, r.t_start_us - PLAY_CUT_SIDE_US), stopUs: r.t_start_us + PLAY_CUT_SIDE_US }
  return { fromUs: Math.max(0, r.t_start_us - PLAY_LEAD_IN_US), stopUs: r.t_end_us + PLAY_TAIL_US }
}

/** The range under `tUs` or the first after it (`ranges` in time order): a
 *  range holds `tUs` before its end, a cut point at or after it. */
export function rangeAtOrAfter(ranges: readonly ChangedRange[], tUs: number): ChangedRange | null {
  return ranges.find(r => (r.t_end_us > r.t_start_us ? r.t_end_us > tUs : r.t_start_us >= tUs)) ?? null
}

/** Play the focused range and pause after it. With none focused, the one
 *  under or after the playhead — past the last, the first — is focused and
 *  played: reviewing starts wherever the user is. The in and out points are
 *  left alone. */
export function playChangedRange(): void {
  const { focus, range } = useReviewFocus.getState()
  let target = focus?.kind === 'range' && range !== null ? range : null
  if (target === null) {
    const ranges = walkableRanges()
    const id = shownTimelineId()
    target = rangeAtOrAfter(ranges, id === null ? 0 : playheadClockUs(id)) ?? ranges[0] ?? null
    if (target === null) return
    selectRange(target, null, false)
  }
  const span = rangePlaySpan(target)
  const from = rootUsOf(target.composition_id, span.fromUs)
  const stop = rootUsOf(target.composition_id, span.stopUs)
  if (from === null || stop === null) return
  playRootSpan(from, stop)
  // A play of the Review view's range, the one now focused either way.
  const now = useReviewFocus.getState().focus
  if (now?.kind === 'range' && now.source === 'review') markWhenPlayedThrough(target, stop)
}

let watching: (() => void) | null = null

/** Mark `r` confirmed when the play just started stops at its bound
 *  `stopRootUs` — not short of it (a pause), nor anywhere else (a seek drops
 *  the bound, and the play then stops wherever it is stopped). One play is
 *  confirmed at a time: a new one replaces it. */
function markWhenPlayedThrough(r: ChangedRange, stopRootUs: number): void {
  watching?.()
  const off = usePlaybackStore.subscribe((s, prev) => {
    if (s.requestedPlaying || !prev.requestedPlaying) return
    off()
    if (watching === off) watching = null
    // The transport parks on the last frame before its bound.
    const at = playheadTimeUs()
    if (at <= stopRootUs && at >= stopRootUs - PLAYED_THROUGH_SLACK_US && r.seen === undefined) void markRangeSeen(r, true)
  })
  watching = off
}

/** How far short of its bound a play that stopped there may park: more than
 *  a frame at any project rate. */
const PLAYED_THROUGH_SLACK_US = 100_000
