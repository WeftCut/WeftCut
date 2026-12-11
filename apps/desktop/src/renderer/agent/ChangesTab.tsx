import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, CheckCheck, ChevronDown, ChevronLeft, ChevronRight, MessageSquare, MessageSquarePlus, Play, SquareArrowOutUpRight, Undo2 } from 'lucide-react'
import { useProjectStore } from '../state/projectStore'
import { AppIcon } from '@/components/AppIcon'
import { approveAllChanges, revertAllChanges, setShowUser, useChangeWeights, useChangeWords, useReview, useReviewView } from './reviewStore'
import { changeWeight } from './reviewHighlight'
import { groupChanges, sessionReason, sessionReasonIndex, type ChangeRow } from './changeModel'
import { changePlace, changeTitle, describeChange } from './changeWords'
import { canLocate, locate } from './locate'
import { JumpButton } from './JumpButton'
import { useAgentActivity } from './activityStore'
import { changeStats } from './changeStats'
import { ChangeStatsBar } from './ChangeStatsBar'
import { rangeKey, releaseFocus, selectRange, selectTack, setReviewFocus, setReviewHover, stepRangeTo, useReviewFocus } from './reviewFocus'
import { ActionButton, BeforeButton, RangeBar } from './RangeBar'
import { CompareControls } from './CompareControls'
import { useShownTimelineId } from '../state/compositionAnchorStore'
import { formatTimecode } from '../frames'
import type { Translate } from './changeWords'
import { rangeLine } from './rangeWords'
import { walkChangedRange } from './rangeWalk'
import { layoutRanges, type RangeSpot } from './rangeSpots'
import { isRangeSeen, playSpot, setRangeSeen, syncRangeReviewBaseline, tacksOfRange, useRangeReview } from './rangeReview'
import { openTackComposeFromRange } from './tackCompose'

/** The Changes tab of the shared agent panel (ADR 0115): what differs from the
 *  Review baseline because an agent touched it, grouped by composition and in
 *  timeline order; locate is the editor's alone
 *  (docs/mcp.md#agent-panel-and-lifecycle).
 *
 *  The list is settled as a whole, never row by row: Approve all makes the
 *  current state the baseline, Revert all restores the baseline as one
 *  undoable commit (as a checkpoint restore does, so not under the history
 *  lock). Both compare whole states, so both take the user's own differences
 *  with the agent's.
 *
 *  A note after the list counts the differences only the user made, and its
 *  switch lists them too. They need no approval — the baseline is what the
 *  user accepted, and their own edits are accepted by making them — so the
 *  note comes last and their rows are muted and marked as the user's. Main
 *  sends them only while shown.
 *
 *  Either action names the list on screen; one made after an agent changed
 *  the list does nothing and says so in the toolbar, over the fresh list.
 *
 *  A row's click focuses its change (the review focus, shared with the
 *  timelines: its range washed, its clips or ghost outlined, the others'
 *  marks stepping back); a second click lets it go. Hovering a row outlines
 *  its clips. Neither seeks — Locate does.
 *

 *  PROTOTYPE (proto/review-ranges): read range first. The changed ranges of
 *  the timeline on screen are the list's rows (`rangeSpots.ts`), one open at
 *  a time — the focused one, an accordion over the single review focus. An
 *  open range holds its controls (play, before, tack, seen, its neighbours)
 *  and the rows of its own changes; a change that plays differently in
 *  other ranges too is listed in full there as well and names them. The
 *  shared kinds (a role's gain, a composition's track order, a Motif) have
 *  one section above; what plays the same here, and other timelines'
 *  changes, close the list. A click on a row of an open range steps to it,
 *  keeping the range.
 *
 *  Each row describes one entity and identifies its work session. A row whose
 *  change the film shows less loudly than its class (`ReviewWeight`) says so
 *  at the end of its line, as its clip's tooltip does; a quiet one's badge
 *  steps back, in place — the order stays the entity diff's.
 */
export function ChangesTab({ editor }: { editor: boolean }) {
  const { t } = useTranslation()
  const view = useReviewView()
  const showUser = useReview(s => s.showUser)
  const stale = useReview(s => s.actionStale)
  const summary = useProjectStore(s => s.summary)
  const [busy, setBusy] = useState(false)
  const focus = useReviewFocus(s => s.focus)
  const range = useReviewFocus(s => s.range)
  const rangeFocus = focus?.kind === 'range' && focus.source === 'review' ? focus : null
  const list = useRef<HTMLDivElement>(null)
  const activity = useAgentActivity(s => s.snapshot)
  const reasons = useMemo(() => sessionReasonIndex(activity), [activity])
  const words = useChangeWords({ frame: 'review' })
  const weights = useChangeWeights()
  const unreviewed = view?.unreviewed ?? []
  const stats = useMemo(() => changeStats({ unreviewed: view?.unreviewed ?? [] }), [view?.unreviewed])
  const shownId = useShownTimelineId()
  const rootId = summary?.root_id ?? null
  const rows = useMemo(
    () => (view ? groupChanges(view.unreviewed, showUser ? view.user : [], rootId).flatMap(g => g.rows) : []),
    [view, showUser, rootId])
  const ranges = useMemo(
    () => (view ? view.ranges.filter(r => r.composition_id === shownId && (showUser || r.source !== 'user')) : []),
    [view, shownId, showUser])
  const layout = useMemo(() => layoutRanges(ranges, rows, shownId), [ranges, rows, shownId])
  const seen = useRangeReview(s => s.seen)
  const tackLinks = useRangeReview(s => s.tacks)
  const openTacks = useMemo(() => new Map((activity?.tacks ?? []).filter(x => x.status === 'open').map(x => [x.id, x])), [activity?.tacks])
  useEffect(() => { syncRangeReviewBaseline(view?.version.baseline_revision ?? null) }, [view?.version.baseline_revision])

  // The open range: the focused one, or the first holding a focused change.
  const openKey = useMemo(() => {
    if (rangeFocus !== null && range !== null) return rangeKey(range)
    if (focus?.kind === 'change' && focus.source === 'review') {
      const spot = layout.spots.find(s => s.rows.some(r => r.change.id === focus.id))
      return spot ? rangeKey(spot.range) : null
    }
    return null
  }, [rangeFocus, range, focus, layout.spots])
  const selected = focus?.kind === 'change' && focus.source === 'review' ? focus.id : rangeFocus?.step ?? null

  // A ghost, a ruler range, a walk or a band focuses something; bring its
  // row into view — the open range's head, or the change stepped to.
  useEffect(() => {
    if (focus?.kind === 'tack' || focus === null || focus.source !== 'review') return
    const id = focus.kind === 'change' ? focus.id : focus.step
    const row = id !== null
      ? list.current?.querySelector<HTMLElement>(`[data-change-id="${CSS.escape(id)}"]`)
      : list.current?.querySelector<HTMLElement>('[data-spot-open]')
    row?.scrollIntoView?.({ block: 'nearest' })
  }, [focus])
  // A row unmounted under the pointer never hears it leave.
  useEffect(() => () => {
    if (useReviewFocus.getState().hover?.kind === 'change') setReviewHover(null)
  }, [])

  const locked = activity?.lock_reason != null
  const settle = async (run: () => Promise<boolean>) => {
    if (busy) return
    setBusy(true)
    try { await run() } finally { setBusy(false) }
  }

  const heading = (id: string | null): string =>
    id === null ? t('changes.group_project') : words.compositionName(id) ?? t('changes.group_gone')

  const row = (r: ChangeRow, spot: RangeSpot | null) => {
    const { change: c, source } = r
    const when = changePlace(c, words)
    const reason = source === 'agent' ? sessionReason(c, reasons) : null
    const locatable = editor && canLocate({ kind: 'change', change: c })
    const focused = selected === c.id
    const weight = changeWeight(c, weights)
    const note = weight === 'soft' || weight === 'quiet' ? t(`changes.weight_${weight}`) : null
    const also = spot?.also.get(c.id) ?? []
    const others = layout.spots.filter(s => also.includes(s.index))
    return <article key={`${spot?.index ?? 'x'}-${source}-${c.id}`} data-change-id={c.id} data-source={source} data-selected={focused ? 'true' : undefined}
      data-review-weight={weight ?? undefined} data-in-range={spot !== null || undefined}
      className={`agent-change class-${c.class} source-${source}`}
      onMouseEnter={() => setReviewHover({ kind: 'change', source: 'review', id: c.id })} onMouseLeave={() => setReviewHover(null)}>
      <div className="agent-tack-row">
        <button type="button" className="agent-tack-main agent-change-main" aria-pressed={focused}
          onClick={() => spot !== null && rangeFocus !== null ? stepRangeTo(focused ? null : c.id) : setReviewFocus(focused ? null : { kind: 'change', source: 'review', id: c.id })}>
          <span className={`agent-change-badge class-${c.class}`}>{t(`changes.class_${c.class}`)}</span>
          <span className="agent-activity-copy agent-change-copy"><span>{changeTitle(c, words)}</span>
            <small title={when?.timecode}>{[describeChange(c, words), when?.text].filter(Boolean).join(' · ')}
              {note && <span className="agent-change-weight">{' · '}{note}</span>}</small>
            {reason && <small className="agent-change-from">{t('changes.from_session', { reason })}</small>}</span>
        </button>
        {others.length > 0 && <span className="agent-change-also">{others.map(o =>
          <button key={o.index} type="button" title={t('changes.spot.also_hint', { index: o.index })}
            onClick={() => selectRange(o.range, c.id)}>{t('changes.spot.also', { index: o.index })}</button>)}</span>}
        {source === 'user' && <span className="agent-change-mine" title={t('changes.mine_hint')}>{t('changes.mine')}</span>}
        {editor ? <button type="button" aria-label={t('changes.locate')} title={t('changes.locate')} disabled={!locatable}
          onClick={() => locate({ kind: 'change', change: c })}><AppIcon icon={SquareArrowOutUpRight} size="body" /></button>
          : <JumpButton item={{ kind: 'change', change: c }} onJump={() => setReviewFocus({ kind: 'change', source: 'review', id: c.id })} />}
      </div>
    </article>
  }

  const tr = t as unknown as Translate
  const fps = shownId === null ? null : words.fps(shownId)
  const spotView = (spot: RangeSpot) => {
    const r = spot.range
    const key = rangeKey(r)
    const open = openKey === key
    const isSeen = isRangeSeen(r, seen)
    const tackIds = tacksOfRange(r, ranges, tackLinks).filter(id => openTacks.has(id))
    const line = rangeLine(r, tr)
    const at = fps ? formatTimecode(r.t_start_us, fps.num, fps.den) : null
    const names = spot.rows.slice(0, 2).map(x => changeTitle(x.change, words))
    const more = spot.rows.length - names.length
    const summaryLine = names.join(t('changes.detail.list_separator')) + (more > 0 ? t('changes.spot.more', { count: more }) : '')
    return <section key={key} className={`agent-range-spot class-${r.class}`} data-spot-open={open || undefined} data-seen={isSeen || undefined}>
      <div className="agent-range-spot-head">
        <button type="button" className="agent-range-spot-toggle" aria-expanded={open}
          onClick={() => (open ? releaseFocus() : selectRange(r))}>
          <AppIcon icon={open ? ChevronDown : ChevronRight} size="body" />
          <span className="agent-range-spot-index">{t('changes.range_bar.spot', { index: spot.index, count: layout.spots.length })}</span>
          <span className="agent-activity-copy"><span>{line}</span>
            <small>{[at, t('changes.spot.count', { count: spot.rows.length }), open ? null : summaryLine].filter(Boolean).join(' · ')}</small></span>
        </button>
        {tackIds.length > 0 && <button type="button" className="agent-range-spot-tacks"
          title={tackIds.map(id => openTacks.get(id)?.label ?? '').join('\n')}
          onClick={() => selectTack(tackIds[0]!)}><AppIcon icon={MessageSquare} size="body" />{tackIds.length}</button>}
        <button type="button" className="agent-range-spot-seen" aria-pressed={isSeen}
          title={t(isSeen ? 'changes.spot.seen_on' : 'changes.spot.seen_off')}
          onClick={() => setRangeSeen(r, !isSeen)}><AppIcon icon={Check} size="body" /></button>
      </div>
      {open && <>
        <div className="agent-range-bar agent-range-spot-bar" role="group" aria-label={t('changes.range_bar.label')}>
          <button type="button" className="agent-range-bar-play" onClick={() => playSpot(r)}>
            <AppIcon icon={Play} size="body" /><span>{t('changes.range_bar.play')}</span></button>
          <BeforeButton range={r} />
          <CompareControls />
          <button type="button" className="agent-range-bar-play" title={t('changes.spot.tack_hint')}
            onClick={() => openTackComposeFromRange(r)}>
            <AppIcon icon={MessageSquarePlus} size="body" /><span>{t('changes.spot.tack')}</span></button>
          <span className="agent-range-bar-line" />
          <span className="agent-range-bar-spots">
            <ActionButton icon={ChevronLeft} action="seekPrevChangedRange" disabled={spot.index === 1} onClick={() => walkChangedRange(-1)} />
            <ActionButton icon={ChevronRight} action="seekNextChangedRange" disabled={spot.index === layout.spots.length} onClick={() => walkChangedRange(1)} />
          </span>
        </div>
        {spot.rows.map(x => row(x, spot))}
        {spot.same > 0 && <p className="agent-range-spot-wide" title={t('changes.spot.same_hint')}>{t('changes.spot.same', { count: spot.same })}</p>}
        {spot.wide > 0 && <p className="agent-range-spot-wide">{t('changes.spot.wide', { count: spot.wide })}</p>}
      </>}
    </section>
  }

  const userCount = view?.user_count ?? 0
  const empty = !view ? 'changes.loading' : !view.has_baseline ? 'changes.no_baseline' : 'changes.empty'
  const toolbar = stale || unreviewed.length > 0
  const anything = rows.length > 0
  const seenCount = layout.spots.filter(s => isRangeSeen(s.range, seen)).length
  /** The user's own changes, below the list: how many, and the switch that
   *  lists them. Last, since they need no review. */
  const userNote = userCount > 0 && <p className="agent-changes-user-note">
    <span>{t('changes.user_note', { count: userCount })}</span>{' · '}
    <button type="button" aria-pressed={showUser} title={t('changes.show_mine_hint')}
      onClick={() => setShowUser(!showUser)}>{t(showUser ? 'changes.hide_user' : 'changes.show_user')}</button>
  </p>
  const section = (key: string, title: string, list: ChangeRow[], hint?: string) => list.length > 0 &&
    <section key={key} className="agent-work-group agent-change-group">
      <h3 className="agent-change-group-heading" title={hint}><span>{title}</span>
        <small>{t('changes.group_count', { count: list.filter(r => r.source === 'agent').length })}</small></h3>
      {list.map(x => row(x, null))}
    </section>
  return <div className="agent-tacks agent-changes" role="tabpanel" aria-label={t('agent_panel.tab_changes')}>
    {/* The unreviewed count is the tab's badge; the subtitle, its title. The
        toolbar holds what the list amounts to (+ − ~) and what can act on it,
        while something awaits review. */}
    {toolbar && <div className="agent-activity-toolbar">
      {unreviewed.length > 0 && <ChangeStatsBar stats={stats} />}
      {stale && <span className="agent-changes-stale" role="status" title={t(`changes.${stale}_stale`)}>{t(`changes.${stale}_stale_short`)}</span>}
      {unreviewed.length > 0 && <span className="agent-changes-actions">
        <button type="button" className="agent-changes-revert-all" disabled={busy || locked}
          title={locked ? t('changes.revert_all_locked') : t('changes.revert_all_hint')}
          onClick={() => void settle(revertAllChanges)}><AppIcon icon={Undo2} size="body" />{t('changes.revert_all')}</button>
        <button type="button" className="agent-changes-approve-all" disabled={busy} title={t('changes.approve_all_hint')}
          onClick={() => void settle(approveAllChanges)}><AppIcon icon={CheckCheck} size="body" />{t('changes.approve_all')}</button>
      </span>}
    </div>}
    <RangeBar source="review" overview
      extra={layout.spots.length > 0 && <span className="agent-range-bar-seen">{t('changes.spot.seen_count', { seen: seenCount, count: layout.spots.length })}</span>} />
    <div className="agent-activity-list" ref={list}>
      {!anything && (view
        ? <div className="agent-empty"><p>{t(empty)}</p>{userNote}<p className="agent-empty-subtitle">{t('changes.retention')}</p></div>
        : <p className="agent-empty">{t(empty)}</p>)}
      {section('wide', t('changes.spot.wide_title'), layout.wide, t('changes.spot.wide_hint'))}
      {layout.spots.length > 0 && <div className="agent-range-spots">{layout.spots.map(spotView)}</div>}
      {layout.elsewhere.map(g => section(`in-${g.compositionId ?? 'project'}`, heading(g.compositionId), g.rows))}
      {section('still', t('changes.spot.still_title'), layout.still, t('changes.spot.still_hint'))}
      {anything && userNote}
      {anything && <p className="agent-retention-note agent-list-footnote">{t('changes.retention')}</p>}
    </div>
  </div>
}
