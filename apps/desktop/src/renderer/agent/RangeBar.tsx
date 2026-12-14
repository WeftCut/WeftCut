import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUpRight, ChevronLeft, ChevronRight, ListFilter, Play, type LucideIcon } from 'lucide-react'
import { AppTooltip, AppTooltipGroup } from '@/components/AppTooltip'
import { AppIcon } from '@/components/AppIcon'
import { ACTION_DEFS, type ActionId } from '../shortcuts/defs'
import { useEffectiveBindings } from '../shortcuts/bindings-context'
import { resolveAccelerator } from '../shortcuts/match'
import { displayedFrameStartUs } from '../frames'
import { openComposition, useShownTimelineId } from '../state/compositionAnchorStore'
import { useLocalPlayheadUsThrottled } from '../state/playheadProjection'
import { useProjectStore } from '../state/projectStore'
import type { Translate } from './changeWords'
import { rangeLine, rangesTotal } from './rangeWords'
import { nextRange, playChangedRange, walkChangedRange } from './rangeWalk'
import { RangeScrubber } from './RangeScrubber'
import { rangeKey, rangeStepsIn, releaseFocus, useReviewFocus, type ChangeSource } from './reviewFocus'
import type { ReviewRangeMark } from './reviewHighlight'
import { useCompositionChangeRanges, useReview } from './reviewStore'

const byTime = (a: ReviewRangeMark, b: ReviewRangeMark) => a.tStartUs - b.tStartUs || a.tEndUs - b.tEndUs

/** The changed ranges (ADR 0169) of the timeline on screen, at the head of
 *  the tab whose list the bands paint — the Changes tab, or the Activity tab
 *  while a selected call's are up. The one place their count and length are
 *  told: the change stat beside it counts ranges by class.
 *
 *  In the Changes tab, it keeps the timeline's total and hosts playback,
 *  optional hide-confirmed filtering, Group-to-film navigation, and the
 *  neighbour walk (with `i of N` returning to all ranges when one is focused).
 *  Each focused range card below owns its own local scrubber, tacks and
 *  confirm mark (ADR 0195).
 *
 *  In the Activity tab, with one focused it narrows to that range, its step
 *  count, and its local scrubber. The neighbours are the same walk as
 *  Alt+↑/↓, so they seek. */
export function RangeBar({ source, hideConfirmed = false, onToggleHideConfirmed }: {
  source: ChangeSource
  hideConfirmed?: boolean
  onToggleHideConfirmed?: () => void
}) {
  const { t } = useTranslation()
  const focus = useReviewFocus(s => s.focus)
  const range = useReviewFocus(s => s.range)
  const highlighted = useReview(s => s.activity?.status === 'ready')
  const rootId = useProjectStore(s => s.summary?.root_id ?? null)
  const shownId = useShownTimelineId()
  const focused = source === 'activity' && focus?.kind === 'range' && focus.source === source && range !== null
  const reviewFocused = source === 'review' && focus?.kind === 'range' && focus.source === 'review' && range !== null
  // A call's changes have no rows: its range steps in its own order.
  const steps = useMemo(() => (focused ? rangeStepsIn(range, source, []) : []), [focused, range, source])
  const spots = useCompositionChangeRanges(focused ? range.composition_id : shownId)
  const film = useCompositionChangeRanges(rootId)
  const order = useMemo(() => [...spots].sort(byTime), [spots])
  const reviewSpot = reviewFocused ? order.findIndex(m => rangeKey(m.range) === rangeKey(range)) : -1
  // The arrows' ends from the playhead, by displayed frame as the walk
  // decides them: only read while no range on this timeline is focused.
  const playheadUs = useLocalPlayheadUsThrottled(shownId, 100, !focused && reviewSpot < 0 && order.length > 0)
  const comp = useProjectStore(s => (shownId === null ? undefined : s.summary?.compositions[shownId]))
  const frameOf = (us: number) => (comp === undefined ? us : displayedFrameStartUs(us, comp.fps_num, comp.fps_den))
  if (focused) {
    const key = rangeKey(range)
    const spot = order.findIndex(m => rangeKey(m.range) === key)
    const step = focus.step === null ? 0 : steps.indexOf(focus.step) + 1
    const line = rangeLine(range, t as unknown as Translate)
      + (step > 0 ? ` · ${t('changes.range_bar.step', { index: step, count: steps.length })}` : '')
    return <AppTooltipGroup><div className="agent-range-bar" role="group" aria-label={t('changes.range_bar.label')}>
      <div className="agent-range-bar-row">
        <PlayButton label={t('changes.range_bar.play')} />
        <AppTooltip label={line} render={<span className="agent-range-bar-line" />}>{line}</AppTooltip>
        <span className="agent-range-bar-spots">
          {spot >= 0 && <ActionButton icon={ChevronLeft} action="seekPrevChangedRange" label={t('changes.range_bar.prev')} disabled={spot === 0} onClick={() => walkChangedRange(-1)} />}
          {/* Which of the ranges this is, and the way back to all of them:
              the overview's count, narrowed. Not a close: the bar stays. */}
          <AppTooltip label={t('changes.range_bar.back', { count: order.length })}>
            <button type="button" className="agent-range-bar-spot" aria-live="polite"
              onClick={releaseFocus}>{spot >= 0 ? t('changes.range_bar.spot', { index: spot + 1, count: order.length }) : t('changes.range_bar.all', { count: order.length })}</button></AppTooltip>
          {spot >= 0 && <ActionButton icon={ChevronRight} action="seekNextChangedRange" label={t('changes.range_bar.next')} disabled={spot === order.length - 1} onClick={() => walkChangedRange(1)} />}
        </span>
      </div>
      <RangeScrubber range={range} />
    </div></AppTooltipGroup>
  }
  // The bands paint a selected call's ranges or the Review view's: the row
  // stands in the tab whose list they are.
  if (highlighted !== (source === 'activity')) return null
  const inGroup = shownId !== null && shownId !== rootId
  if (order.length === 0 && !(inGroup && film.length > 0)) return null
  const total = rangesTotal(order.map(m => m.range), t as unknown as Translate)
  const line = order.length === 0 ? t('changes.range_bar.group_none')
    : inGroup ? t('changes.range_bar.group_total', { total }) : total
  const ranges = order.map(m => m.range)
  const confirmedCount = source === 'review' ? ranges.filter(r => r.seen === true).length : 0
  const prevDisabled = reviewSpot >= 0 ? reviewSpot === 0 : nextRange(ranges, { playheadUs }, -1, frameOf) === null
  const nextDisabled = reviewSpot >= 0 ? reviewSpot === order.length - 1 : nextRange(ranges, { playheadUs }, 1, frameOf) === null
  return <AppTooltipGroup><div className="agent-range-bar" role="group" aria-label={t('changes.range_bar.label')}>
    <div className="agent-range-bar-row">
      {order.length > 0 && <PlayButton label={t(reviewSpot >= 0 ? 'changes.range_bar.play' : 'changes.range_bar.review')} />}
      <span className="agent-range-bar-line">{line}</span>
      {inGroup && film.length > 0 && rootId !== null && <AppTooltip label={t('changes.range_bar.film_hint')}>
        <button type="button" className="agent-range-bar-film" onClick={() => openComposition(rootId, null)}>
          <span>{t('changes.range_bar.film', { count: film.length })}</span><AppIcon icon={ArrowUpRight} size="body" /></button></AppTooltip>}
      {confirmedCount > 0 && onToggleHideConfirmed && <AppTooltip label={t(hideConfirmed ? 'changes.range_bar.show_confirmed' : 'changes.range_bar.hide_confirmed')}>
        <button type="button" className="agent-range-bar-filter" aria-pressed={hideConfirmed}
          aria-label={t(hideConfirmed ? 'changes.range_bar.show_confirmed' : 'changes.range_bar.hide_confirmed')}
          onClick={onToggleHideConfirmed}><AppIcon icon={ListFilter} size="body" /></button></AppTooltip>}
      {order.length > 0 && <span className="agent-range-bar-spots">
        <ActionButton icon={ChevronLeft} action="seekPrevChangedRange" label={t('changes.range_bar.prev')} disabled={prevDisabled} onClick={() => walkChangedRange(-1)} />
        {reviewSpot >= 0 && <AppTooltip label={t('changes.range_bar.back', { count: order.length })}>
          <button type="button" className="agent-range-bar-spot" aria-live="polite"
            onClick={releaseFocus}>{t('changes.range_bar.spot', { index: reviewSpot + 1, count: order.length })}</button></AppTooltip>}
        <ActionButton icon={ChevronRight} action="seekNextChangedRange" label={t('changes.range_bar.next')} disabled={nextDisabled} onClick={() => walkChangedRange(1)} />
      </span>}
    </div>
  </div></AppTooltipGroup>
}

/** An icon button named by its tooltip: the label, then its key as a key cap.
 *  Buttons stay focusable at an end (`aria-disabled`), so a keyboard walk
 *  through them never drops focus out of the panel, where Esc steps back and
 *  then lets go. */
function BarButton({ icon, label, keyCap, disabled = false, onClick }: { icon: LucideIcon; label: string; keyCap?: string | undefined; disabled?: boolean; onClick: () => void }) {
  return <AppTooltip label={label} keyCap={keyCap}>
    <button type="button" aria-label={label} aria-disabled={disabled || undefined}
      onClick={() => { if (!disabled) onClick() }}><AppIcon icon={icon} size="body" /></button></AppTooltip>
}

/** The name of an action and its key, as the Quick Actions strip shows them. */
export function useActionTip(action: ActionId): { label: string; keyCap: string | undefined } {
  const { t } = useTranslation()
  const binding = useEffectiveBindings(action)
  return { label: t(ACTION_DEFS[action].labelKey), keyCap: binding ? resolveAccelerator(binding) : undefined }
}

/** A bar button that is also a key: named in the bar's words, the action's
 *  key beside the name. */
function ActionButton({ icon, action, label, disabled, onClick }: { icon: LucideIcon; action: ActionId; label: string; disabled?: boolean; onClick: () => void }) {
  const tip = useActionTip(action)
  return <BarButton icon={icon} label={label} keyCap={tip.keyCap} disabled={disabled ?? false} onClick={onClick} />
}

/** Play, named in words: the one action of the row. */
function PlayButton({ label }: { label: string }) {
  const tip = useActionTip('playChangedRange')
  return <AppTooltip label={tip.label} keyCap={tip.keyCap}>
    <button type="button" className="agent-range-bar-play" onClick={playChangedRange}>
      <AppIcon icon={Play} size="body" /><span>{label}</span>
    </button></AppTooltip>
}
