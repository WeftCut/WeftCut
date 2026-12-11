// PROTOTYPE (proto/review-compare): play a changed range as it was in the
// review baseline. The preview (picture and sound) composites the baseline
// summary over the range's baseline span with the same lead-in and tail a
// range play uses, then hands the preview back to the live project and parks
// the playhead where the range plays now. The timeline and panels never
// leave the live project. Throwaway: root-timeline ranges only, review
// ranges only (an activity's ranges have another "before").
import { create } from 'zustand'
import type { ChangedRange } from '../../shared/review'
import { reviewBaselineSummary } from '../ipc'
import { previewAudioEngine } from '../render/audio/previewAudioSession'
import { previewRenderTargetId } from '../state/compositionAnchorStore'
import { seekToClamped } from '../state/navigation'
import { rootUsOf } from '../state/playheadProjection'
import { setPreviewOverride } from '../state/previewProjectOverride'
import { PLAY_CUT_SIDE_US, PLAY_LEAD_IN_US, PLAY_TAIL_US, rangePlaySpan } from './rangeWalk'
import { rangeKey } from './reviewFocus'
import { liveCompareRunning, toggleLiveCompare, useCompareLive } from './reviewCompareLive'

interface CompareState {
  /** The range whose baseline is on the preview, by `rangeKey`. */
  showing: string | null
  loading: boolean
  /** Why the last compare did not start, for the bar's title. */
  refused: string | null
}

export const useReviewCompare = create<CompareState>(() => ({ showing: null, loading: false, refused: null }))

/** What a before-play runs on the baseline's clock: the range play's span,
 *  measured on the baseline side. An addition had no width there, so it plays
 *  the cut-point span around where it was inserted. */
export function beforePlaySpan(r: ChangedRange): { fromUs: number; stopUs: number } {
  if (r.before_end_us <= r.before_start_us) {
    return { fromUs: Math.max(0, r.before_start_us - PLAY_CUT_SIDE_US), stopUs: r.before_start_us + PLAY_CUT_SIDE_US }
  }
  return { fromUs: Math.max(0, r.before_start_us - PLAY_LEAD_IN_US), stopUs: r.before_end_us + PLAY_TAIL_US }
}

let release: (() => void) | null = null

/** Play `range` as the baseline had it; a second press while it plays stops.
 *  With a live compare mode chosen (CompareControls), both sides play at once
 *  instead (reviewCompareLive.ts). */
export async function playRangeBefore(range: ChangedRange): Promise<void> {
  if (liveCompareRunning() || useCompareLive.getState().mode !== 'sequential') return toggleLiveCompare(range)
  return playRangeBeforeSequential(range)
}

export async function playRangeBeforeSequential(range: ChangedRange): Promise<void> {
  if (release !== null) { endCompare(); return }
  if (useReviewCompare.getState().loading) return
  useReviewCompare.setState({ loading: true, refused: null })
  let summary
  try { summary = await reviewBaselineSummary() }
  catch (error) { console.warn('[review compare] baseline read failed', error); useReviewCompare.setState({ loading: false, refused: String(error) }); return }
  const target = previewRenderTargetId() ?? summary?.root_id ?? null
  if (summary === null || summary === undefined) { useReviewCompare.setState({ loading: false, refused: 'no review baseline' }); return }
  // The baseline span is on the range's composition clock. The preview plays
  // its target's clock, so the two must be the same timeline (a Group's
  // range seen from the film would need the baseline's placement of it).
  if (range.composition_id !== target || summary.compositions[range.composition_id] === undefined) {
    useReviewCompare.setState({ loading: false, refused: 'prototype: open the timeline the range is on' })
    return
  }
  const engine = previewAudioEngine()
  setPreviewOverride(summary) // the preview session re-reads it synchronously
  const span = beforePlaySpan(range)
  engine.seek(span.fromUs)
  engine.play(span.stopUs)
  useReviewCompare.setState({ showing: rangeKey(range), loading: false })
  const offState = engine.onStateChange(s => { if (!s.requestedPlaying) endCompare() })
  // Any seek after ours (a ruler press, a walk) is the user leaving.
  const offSeek = engine.onSeek(() => endCompare(false))
  release = () => {
    offState(); offSeek()
    setPreviewOverride(null)
    useReviewCompare.setState({ showing: null })
    release = null
  }
  const parked = range
  parkAfter = () => {
    const now = rootUsOf(parked.composition_id, rangePlaySpan(parked).fromUs)
    if (now !== null) seekToClamped(now)
  }
}

let parkAfter: (() => void) | null = null

/** Hand the preview back to the live project. A compare that ran out parks the
 *  playhead on the range's live play span start, so Shift+Space plays "after"
 *  next; one the user left by seeking stays where they went. */
export function endCompare(park = true): void {
  const r = release, p = parkAfter
  if (r === null) return
  parkAfter = null
  r()
  if (park) p?.()
}
