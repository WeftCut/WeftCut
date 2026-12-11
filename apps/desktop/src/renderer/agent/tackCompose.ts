// The new-tack draft (ADR 0185, ADR 0191): where the user's tack will sit and
// what they have written so far, as module-level state so the command works
// with every panel closed — App renders the card. Also whether the next
// timeline drag picks a tack's range (`N`, `timeline/TackDragOverlay`): one
// gesture, then the timeline is back to what it was.
import { create } from 'zustand'
import { displayedFrameStartUs } from '../frames'
import { focusedPlayheadUs } from '../state/playheadProjection'
import { currentOpenComposition, useProjectStore } from '../state/projectStore'
import { rangeInUs, rangeOutUs, resolveMarkedRange } from '../state/rangeStore'
import type { ChangedRange } from '../../shared/review'

export interface TackPlace { compositionId: string; tUs: number; endTUs: number | null }

/** The pointer on an armed timeline: the frame under it before the press, the
 *  range while the button is down. `flip` puts the flag on the mark's left,
 *  where the pointer is near the timeline's right edge. Written by
 *  `timeline/TackDragOverlay`, drawn by `timeline/TackMarks` in the Time mark
 *  layer of each timeline showing the composition. */
export interface TackDragPreview {
  compositionId: string
  hover: { timeUs: number; snapped: boolean; flip: boolean } | null
  span: { fromUs: number; toUs: number; toSnapped: boolean; flip: boolean } | null
}

interface TackComposeState {
  place: TackPlace | null
  /** Counts the times the user picked a place (`N`, the New tack command).
   *  Moving an end of the range keeps it, so the card stays where the user put
   *  it and the keyboard stays in the field being typed in. */
  pick: number
  /** Counts the times the keyboard went back to the draft's words after the
   *  user worked an end on the timeline, which took the focus there. */
  toWords: number
  /** The draft's words. Kept while its ends move, dropped with the draft. */
  text: string
  dragArmed: boolean
  preview: TackDragPreview | null
  /** The draft's range as a timeline draws it (`timeline/TackMarks`); the
   *  card points at it. Null while no timeline on screen shows the place. */
  anchor: Element | null
  /** The span of the changed range the draft was opened from in the Changes
   *  tab (ADR 0195), which the tack keeps; null for any other pick. Kept while
   *  the user moves the draft's ends: it is still about that range. */
  fromRange: { t_start_us: number; t_end_us: number } | null
}

export const useTackComposeStore = create<TackComposeState>(() => ({ place: null, pick: 0, toWords: 0, text: '', dragArmed: false, preview: null, anchor: null, fromRange: null }))

export const useTackDragArmed = (): boolean => useTackComposeStore((s) => s.dragArmed)

/** The next press on a timeline picks a tack's range instead of editing. */
export function armTackDrag(): void {
  useTackComposeStore.setState({ dragArmed: true })
}

export function disarmTackDrag(): void {
  useTackComposeStore.setState({ dragArmed: false, preview: null })
}

export function setTackDragPreview(preview: TackDragPreview | null): void {
  useTackComposeStore.setState({ preview })
}

/** The armed drag's pointer on `compositionId`, or null. */
export const useTackDragPreview = (compositionId: string | null): TackDragPreview | null =>
  useTackComposeStore((s) => (s.preview !== null && s.preview.compositionId === compositionId ? s.preview : null))

/** A new draft at a place the user picked; ends the drag that picked it. One
 *  draft at a time: an open one is dropped, words and all. Its range is not
 *  re-picked but moved by its ends (`setTackComposeEnd`, the grips), so a
 *  pick is always a new tack. Only a finished pick drops it: an `N` given up
 *  with Escape leaves the open draft as it was. */
export function openTackComposeAt(place: TackPlace): void {
  useTackComposeStore.setState((s) => ({ place, pick: s.pick + 1, text: '', dragArmed: false, preview: null, fromRange: null }))
}

/** A new draft over changed range `r`: its range the range's span, a cut
 *  point the cut itself. The tack it becomes keeps the range's changes. */
export function openTackComposeFromRange(r: ChangedRange): void {
  const place = { compositionId: r.composition_id, tUs: r.t_start_us, endTUs: r.t_end_us > r.t_start_us ? r.t_end_us : null }
  const fromRange = { t_start_us: r.t_start_us, t_end_us: r.t_end_us }
  useTackComposeStore.setState((s) => ({ place, pick: s.pick + 1, text: '', dragArmed: false, preview: null, fromRange }))
}

/** The draft's range with its ends at `aUs` and `bUs`, in either order; one
 *  time is a point. Not a new pick: the draft keeps its card and its words. */
export function setTackComposeRange(aUs: number, bUs: number): void {
  const place = useTackComposeStore.getState().place
  if (place === null) return
  const tUs = Math.max(0, Math.min(aUs, bUs)), hi = Math.max(0, aUs, bUs)
  const endTUs = hi > tUs ? hi : null
  if (tUs === place.tUs && endTUs === place.endTUs) return
  useTackComposeStore.setState({ place: { ...place, tUs, endTUs } })
}

/** Hand the keyboard back to the draft's words, as a pick does, without
 *  re-placing the card. */
export function focusTackComposeWords(): void {
  useTackComposeStore.setState((s) => ({ toWords: s.toWords + 1 }))
}

/** Type one end of the draft's range: the other end stays, and the two are
 *  put in order. A point has its start and its end at one time; typing its
 *  start moves the point, typing its end opens a range from it. */
export function setTackComposeEnd(end: 'start' | 'end', us: number): void {
  const place = useTackComposeStore.getState().place
  if (place === null) return
  if (end === 'start') setTackComposeRange(us, place.endTUs ?? us)
  else setTackComposeRange(place.tUs, us)
}

/** Where a new tack goes: the marked range while the open timeline is the
 *  film's (the range is root time) and both its ends are marked, else the
 *  frame under the playhead. One mark alone would stretch the tack to the
 *  film's start or end, which nobody pointed at. */
export function newTackPlace(): TackPlace | null {
  const open = currentOpenComposition()
  if (!open) return null
  const inUs = rangeInUs(), outUs = rangeOutUs()
  if (open.id === useProjectStore.getState().summary?.root_id && inUs !== null && outUs !== null) {
    const marked = resolveMarkedRange(inUs, outUs, open.duration_us)
    if (marked) return { compositionId: open.id, tUs: marked.startUs, endTUs: marked.endUs }
  }
  return { compositionId: open.id, tUs: displayedFrameStartUs(focusedPlayheadUs(), open.fps_num, open.fps_den), endTUs: null }
}

export function openTackCompose(): void {
  const place = newTackPlace()
  if (place) useTackComposeStore.setState((s) => ({ place, pick: s.pick + 1, text: '', fromRange: null }))
}

export function setTackComposeText(text: string): void {
  useTackComposeStore.setState({ text })
}

/** Drops the draft, words included. */
export function closeTackCompose(): void {
  useTackComposeStore.setState({ place: null, text: '', fromRange: null })
}

// The draft belongs to its composition in this opening: closing the project or
// removing the composition drops it, as a tack would go. The card does not hold
// the user, so a project can close under an open draft, and a draft carried
// into the next project would tack a place that is not there.
useProjectStore.subscribe((s) => {
  const place = useTackComposeStore.getState().place
  if (place !== null && s.summary?.compositions[place.compositionId] === undefined) closeTackCompose()
})

/** Publish the element drawing the draft's range. The returned unregister is
 *  identity-guarded, so a stale cleanup after a remount keeps the newer one. */
export function registerTackDraftAnchor(el: Element): () => void {
  useTackComposeStore.setState({ anchor: el })
  return () => {
    if (useTackComposeStore.getState().anchor === el) useTackComposeStore.setState({ anchor: null })
  }
}
