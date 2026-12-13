import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUpRight, CheckCheck, ChevronDown, ChevronRight, Circle, CircleCheck, MessageSquare, MessageSquarePlus, SquareArrowOutUpRight, Undo2 } from 'lucide-react'
import { useProjectStore } from '../state/projectStore'
import { AppIcon } from '@/components/AppIcon'
import { approveAllChanges, markRangeSeen, revertAllChanges, useChangeWeights, useChangeWords, useReview, useReviewView } from './reviewStore'
import { changeWeight } from './reviewHighlight'
import { groupChanges, sessionReason, sessionReasonIndex, type ChangeRow } from './changeModel'
import { changePlace, changeTitle, describeChange } from './changeWords'
import { canLocate, locate } from './locate'
import { JumpButton } from './JumpButton'
import { useAgentActivity } from './activityStore'
import { changeStats } from './changeStats'
import { ChangeStatsBar } from './ChangeStatsBar'
import { rangeKey, releaseFocus, selectRange, selectTack, setReviewFocus, setReviewHover, stepRangeTo, useReviewFocus, type ReviewItem } from './reviewFocus'
import { changeKind, isSharedChange, type ChangedRange, type EntityKey } from '../../shared/review'
import { RangeBar, useActionTip } from './RangeBar'
import { RangeScrubber } from './RangeScrubber'
import { AppTooltip, AppTooltipGroup } from '@/components/AppTooltip'
import { openComposition, useShownTimelineId } from '../state/compositionAnchorStore'
import { formatTimecode } from '../frames'
import type { Translate } from './changeWords'
import { rangeLine, rangeWords } from './rangeWords'
import { layoutRanges, reviewObligationRanges, tacksOver, type RangeSpot } from './rangeSpots'
import { nextUnconfirmedRange, playRange } from './rangeWalk'
import { openTackComposeFromRange } from './tackCompose'

/** A range under the pointer: its heading (`step` null), or a badge in the row
 *  of change `step` naming it as another range that change makes differ. */
const rangeHover = (range: ChangedRange, step: EntityKey | null): ReviewItem =>
  ({ kind: 'range', source: 'review', id: rangeKey(range), range, step })

/** The Changes tab of the shared agent panel (ADR 0115): what differs from the
 *  Review baseline because an agent touched it, read range first (ADR 0195);
 *  locate is the editor's alone (docs/mcp.md#agent-panel-and-lifecycle).
 *
 *  The changed ranges of the timeline on screen (ADR 0169) are the list's
 *  cards (`rangeSpots.ts`), in time order. Single-clicking a card focuses it
 *  (washing its band on the ruler and revealing a local scrubber under the
 *  card) without expanding its entity rows; double-clicking plays it; the
 *  bottom-right count pill expands its entity detail rows on demand. Shared
 *  and source changes (role gain, track order, Motif files) are folded into
 *  each range they affect with inline scope badges. Other timelines' ranges
 *  and changes that play the same on this timeline close the list.
 *
 *  The list is settled as a whole, never row by row: Approve all makes the
 *  current state the baseline, Revert all restores the baseline as one
 *  undoable commit (as a checkpoint restore does, so not under the history
 *  lock). Both compare whole states, so both take the user's own differences
 *  with the agent's.
 *
 *  Nothing here seeks except play, the neighbour walk, local scrubbing, and
 *  Locate. */
export function ChangesTab({ editor }: { editor: boolean }) {
  const { t } = useTranslation()
  const view = useReviewView()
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
  const shownId = useShownTimelineId()
  const rootId = summary?.root_id ?? null
  // The user's own changes come only where a range names them (main's
  // listing), and the layout lists them only under such a range.
  const rows = useMemo(() => (view ? groupChanges(view.unreviewed, view.user, rootId).flatMap(g => g.rows) : []), [view, rootId])
  const allRanges = useMemo(() => view?.ranges ?? [], [view])
  const obligations = useMemo(() => reviewObligationRanges(allRanges, rootId), [allRanges, rootId])
  const ranges = useMemo(() => allRanges.filter(r => r.composition_id === shownId), [allRanges, shownId])
  const otherTimelines = useMemo(() => {
    const byComp = new Map<string, { compositionId: string; total: number; unconfirmed: number }>()
    for (const r of obligations) {
      if (r.composition_id === shownId) continue
      let g = byComp.get(r.composition_id)
      if (!g) byComp.set(r.composition_id, g = { compositionId: r.composition_id, total: 0, unconfirmed: 0 })
      g.total += 1
      if (r.seen !== true) g.unconfirmed += 1
    }
    return [...byComp.values()].sort((a, b) => (a.compositionId === rootId ? -1 : b.compositionId === rootId ? 1 : 0))
  }, [obligations, shownId, rootId])
  const otherUnconfirmed = useMemo(() => otherTimelines.reduce((sum, g) => sum + g.unconfirmed, 0), [otherTimelines])
  const layout = useMemo(() => layoutRanges(ranges, rows, shownId), [ranges, rows, shownId])
  // In a Group, a range the film covers is confirmed in the film: listed, but
  // neither counted nor confirmed here.
  const asked = useMemo(() => {
    const keys = new Set(obligations.map(rangeKey))
    return ranges.filter(r => keys.has(rangeKey(r)))
  }, [obligations, ranges])
  const askedKeys = useMemo(() => new Set(asked.map(rangeKey)), [asked])
  const stats = useMemo(() => changeStats({ ranges: asked, otherUnconfirmed }), [asked, otherUnconfirmed])
  // Approve all leads once every non-duplicated review range is confirmed.
  const ready = obligations.length > 0 && obligations.every(r => r.seen === true)
  const confirmTip = useActionTip('toggleConfirmChangedRange')
  const tacks = activity?.tacks

  // Selection (which range is focused for wash/playback/stepping) is separate
  // from expansion (whether its entity detail rows are open): auditing walks
  // and plays ranges without expanding details unless asked.
  const selectedKey = useMemo(() => {
    if (rangeFocus !== null && range !== null) return rangeKey(range)
    if (focus?.kind === 'change' && focus.source === 'review') {
      const spot = layout.spots.find(s => s.rows.some(r => r.change.id === focus.id))
      return spot ? rangeKey(spot.range) : null
    }
    return null
  }, [rangeFocus, range, focus, layout.spots])
  // Jumping directly to a child change (from a timeline mark or cross-range
  // badge) opens its range so that row is visible.
  const stepKey = useMemo(() => {
    if (rangeFocus !== null && rangeFocus.step !== null && range !== null) return rangeKey(range)
    if (focus?.kind === 'change' && focus.source === 'review') {
      const spot = layout.spots.find(s => s.rows.some(r => r.change.id === focus.id))
      return spot ? rangeKey(spot.range) : null
    }
    return null
  }, [rangeFocus, range, focus, layout.spots])
  const [expandedSpots, setExpandedSpots] = useState<ReadonlySet<string>>(() => new Set())
  const [hideConfirmed, setHideConfirmed] = useState(false)
  const toggleHideConfirmed = () => {
    const next = !hideConfirmed
    setHideConfirmed(next)
    if (next && rangeFocus !== null && range !== null) {
      const held = allRanges.find(r => rangeKey(r) === rangeKey(range)) ?? range
      if (held.seen === true) releaseFocus()
    }
  }
  const visibleSpots = useMemo(
    () => (hideConfirmed ? layout.spots.filter(s => s.range.seen !== true) : layout.spots),
    [hideConfirmed, layout.spots],
  )
  const toggleExpanded = (spot: RangeSpot) => {
    const key = rangeKey(spot.range)
    const currentlyOpen = expandedSpots.has(key) || stepKey === key
    // A change focused inside it holds it open: closing hands the focus to
    // the range itself.
    if (currentlyOpen && stepKey === key) {
      if (rangeFocus !== null) stepRangeTo(null)
      else selectRange(spot.range, null, false)
    }
    setExpandedSpots(prev => {
      const next = new Set(prev)
      if (currentlyOpen) next.delete(key)
      else next.add(key)
      return next
    })
  }
  const selected = focus?.kind === 'change' && focus.source === 'review' ? focus.id : rangeFocus?.step ?? null
  // What changes no playback here is closed until asked for: little to
  // review in it. A change focused from the timeline opens it.
  const [stillOpen, setStillOpen] = useState(false)
  const stillFocused = focus?.kind === 'change' && focus.source === 'review' && layout.still.some(r => r.change.id === focus.id)
  const stillShown = stillOpen || stillFocused

  // A ghost, a ruler range, a walk or a band focuses something; bring its
  // row into view — the open range's head, or the change stepped to.
  useEffect(() => {
    if (focus?.kind === 'tack' || focus === null || focus.source !== 'review') return
    const id = focus.kind === 'change' ? focus.id : focus.step
    const row = id !== null
      ? list.current?.querySelector<HTMLElement>(`[data-change-id="${CSS.escape(id)}"]`)
      : list.current?.querySelector<HTMLElement>('.agent-range-spot[data-selected]')
    row?.scrollIntoView?.({ block: 'nearest' })
  }, [focus])
  // A row unmounted under the pointer never hears it leave.
  useEffect(() => () => {
    const hover = useReviewFocus.getState().hover
    if (hover?.kind === 'change' || hover?.kind === 'range') setReviewHover(null)
  }, [])

  const locked = activity?.lock_reason != null
  const settle = async (run: () => Promise<boolean>) => {
    if (busy) return
    setBusy(true)
    try { await run() } finally { setBusy(false) }
  }

  const heading = (id: string | null): string =>
    id === null ? t('changes.group_project') : words.compositionName(id) ?? t('changes.group_gone')

  const tr = t as unknown as Translate
  const fps = shownId === null ? null : words.fps(shownId)
  const row = (r: ChangeRow, spot: RangeSpot | null, still = false) => {
    const { change: c, source } = r
    const when = changePlace(c, words)
    const reason = source === 'agent' ? sessionReason(c, reasons) : null
    const locatable = editor && canLocate({ kind: 'change', change: c })
    const focused = selected === c.id
    const weight = changeWeight(c, weights)
    // Among the changes that play the same, their line already says a quiet one.
    const note = weight === 'soft' || (weight === 'quiet' && !still) ? t(`changes.weight_${weight}`) : null
    const also = spot?.also.get(c.id) ?? []
    const hoverRow = () => setReviewHover({ kind: 'change', source: 'review', id: c.id })
    const scope = isSharedChange(c.id) ? (changeKind(c) === 'Motif' ? 'source' : 'global') : null
    const others = layout.spots.filter(s => also.includes(s.index))
      .map(s => ({ index: s.index, range: s.range, at: fps ? formatTimecode(s.range.t_start_us, fps.num, fps.den) : rangeLine(s.range, tr) }))
    return <article key={`${spot?.index ?? 'x'}-${source}-${c.id}`} data-change-id={c.id} data-source={source} data-selected={focused ? 'true' : undefined}
      data-review-weight={weight ?? undefined} data-in-range={spot !== null || undefined}
      className={`agent-change class-${c.class} source-${source}`}
      onMouseEnter={hoverRow} onMouseLeave={() => setReviewHover(null)}>
      <div className="agent-tack-row">
        <button type="button" className="agent-tack-main agent-change-main" aria-pressed={focused}
          onClick={() => spot !== null ? selectRange(spot.range, focused ? null : c.id) : setReviewFocus(focused ? null : { kind: 'change', source: 'review', id: c.id })}>
          {/* The class leads the title's line, as small as its word allows:
              a column of its own took the width of every line under it. */}
          <span className="agent-activity-copy agent-change-copy"><span>
            <span className={`agent-change-badge class-${c.class}`}>{t(`changes.class_${c.class}`)}</span><span className="agent-change-title">{changeTitle(c, words)}</span></span>
            <AppTooltip label={when?.timecode ?? null} render={<small />}>{[describeChange(c, words), when?.text].filter(Boolean).join(' · ')}
              {note && <span className="agent-change-weight">{' · '}{note}</span>}</AppTooltip>
            {reason && <small className="agent-change-from">{t('changes.from_session', { reason })}</small>}</span>
        </button>
        {scope !== null && <AppTooltip label={t(`changes.scope_${scope}_hint`)} render={<span className="agent-change-scope" />}>{t(`changes.scope_${scope}`)}</AppTooltip>}
        {source === 'user' && <AppTooltip label={t('changes.mine_hint')} render={<span className="agent-change-mine" />}>{t('changes.mine')}</AppTooltip>}
        {editor ? <AppTooltip label={t('changes.locate')}><button type="button" aria-label={t('changes.locate')} disabled={!locatable}
          onClick={() => locate({ kind: 'change', change: c })}><AppIcon icon={SquareArrowOutUpRight} size="body" /></button></AppTooltip>
          : <JumpButton item={{ kind: 'change', change: c }} onJump={() => setReviewFocus({ kind: 'change', source: 'review', id: c.id })} />}
        {/* The other ranges it makes differ: a line of their own inside the
            row, under its text, so the text keeps its width. */}
        {others.length > 0 && <div className="agent-change-also" role="group" aria-label={t('changes.spot.also_label')}>{others.map(o =>
          <AppTooltip key={o.index} side="bottom" label={t('changes.spot.also_hint', { at: o.at })}>
            <button type="button" aria-label={t('changes.spot.also_hint', { at: o.at })} onClick={() => selectRange(o.range, c.id)}
              onMouseEnter={() => setReviewHover(rangeHover(o.range, c.id))} onMouseLeave={hoverRow}>
              <AppIcon icon={ArrowUpRight} size="caption" />{o.at}</button></AppTooltip>)}</div>}
      </div>
    </article>
  }

  const spotView = (spot: RangeSpot) => {
    const r = spot.range
    const key = rangeKey(r)
    const isSelected = selectedKey === key
    const open = expandedSpots.has(key) || stepKey === key
    const withFilm = !askedKeys.has(key)
    const seen = r.seen === true
    const over = tacksOver(r, tacks ?? [])
    // Its head in the class hue, as the stat and the ruler band show it.
    const said = rangeWords(r, tr)
    const at = fps ? formatTimecode(r.t_start_us, fps.num, fps.den) : null
    // Closed, the sub-row names what made the range; open, its rows list them
    // below so the sub-row keeps the timecode beside the collapse pill.
    const count = spot.rows.length
    const meta = [at, withFilm ? t('changes.spot.with_film') : null,
      open ? null : spot.rows.map(x => changeTitle(x.change, words)).join(t('changes.detail.list_separator'))].filter(Boolean).join(' · ')
    const onConfirm = () => {
      const nextSeen = !seen
      const after = isSelected && nextSeen ? nextUnconfirmedRange(asked, r) : null
      void markRangeSeen(r, nextSeen).then(applied => {
        if (!applied || !isSelected || !nextSeen) return
        const cur = useReviewFocus.getState()
        if (cur.focus?.kind !== 'range' || cur.range === null || rangeKey(cur.range) !== key) return
        if (after !== null) selectRange(after, null, false)
        else releaseFocus()
      })
    }
    // Single click focuses the range without expanding its entity rows; double
    // click plays it directly; the count pill on the sub-row expands details.
    return <section key={key} className={`agent-work-group agent-tack-group agent-range-spot class-${r.class}`}
      data-selected={isSelected ? 'true' : undefined} data-seen={seen || withFilm || undefined}>
      <div className="agent-tack-group-heading agent-range-spot-heading"
        onMouseEnter={() => setReviewHover(rangeHover(r, null))} onMouseLeave={() => setReviewHover(null)}>
        <div className="agent-range-spot-top">
          <button type="button" className="agent-work-heading agent-range-spot-toggle" aria-pressed={isSelected}
            onClick={() => selectRange(r)} onDoubleClick={() => playRange(r)}>
            <strong><span className="agent-range-spot-head">{said.head}</span>{said.notes.map(n => ` · ${n}`).join('')}</strong>
          </button>
          {over.length > 0 && <AppTooltip multiline label={[t('changes.spot.tacks', { count: over.length }), ...over.map(x => x.label)].join('\n')}>
            <button type="button" className="agent-range-spot-tacks" aria-label={t('changes.spot.tacks', { count: over.length })}
              onClick={() => selectTack(over[0]!.id)}><AppIcon icon={MessageSquare} size="body" />{over.length}</button></AppTooltip>}
          <AppTooltip label={t('changes.spot.tack_hint')}>
            <button type="button" aria-label={t('changes.spot.tack_hint')}
              onClick={() => openTackComposeFromRange(r)}><AppIcon icon={MessageSquarePlus} size="body" /></button></AppTooltip>
          {/* Two shapes, not two shades: an empty ring unconfirmed, a ticked one confirmed. */}
          {!withFilm && <AppTooltip label={t(seen ? 'changes.spot.seen_on' : 'changes.spot.seen_off')} keyCap={isSelected ? confirmTip.keyCap : undefined}>
            <button type="button" className="agent-range-spot-seen" aria-pressed={seen}
              aria-label={t(seen ? 'changes.spot.seen_on' : 'changes.spot.seen_off')}
              onClick={onConfirm}><AppIcon icon={seen ? CircleCheck : Circle} size="body" /></button></AppTooltip>}
        </div>
        <div className="agent-range-spot-sub">
          <button type="button" className="agent-range-spot-meta" tabIndex={-1}
            onClick={() => selectRange(r)} onDoubleClick={() => playRange(r)}>
            <small className="agent-range-spot-summary"><span>{meta}</span></small>
          </button>
          {count > 0 && <AppTooltip label={t(open ? 'changes.spot.collapse_details' : 'changes.spot.expand_details')}>
            <button type="button" className="agent-range-spot-expand" aria-expanded={open}
              aria-label={t(open ? 'changes.spot.collapse_details' : 'changes.spot.expand_details')}
              onClick={() => toggleExpanded(spot)}>
              <span>{t('changes.spot.count', { count })}</span>
              <AppIcon icon={open ? ChevronDown : ChevronRight} size="micro" />
            </button></AppTooltip>}
        </div>
        {isSelected && <RangeScrubber range={r} />}
      </div>
      {open && spot.rows.map(x => row(x, spot))}
    </section>
  }

  const userCount = view?.user_count ?? 0
  const empty = !view ? 'changes.loading' : !view.has_baseline ? 'changes.no_baseline' : 'changes.empty'
  const toolbar = stale || unreviewed.length > 0
  const anything = rows.length > 0
  /** The user's own changes need no review, so they are only counted, below
   *  the list: what Revert all would take back with the agent's. */
  const userNote = userCount > 0 && <p className="agent-changes-end-note agent-changes-user-note">{t('changes.user_note', { count: userCount })}</p>
  const section = (key: string, title: string, list: ChangeRow[], hint?: string) => list.length > 0 &&
    <section key={key} className="agent-work-group agent-change-group">
      <AppTooltip label={hint ?? null} render={<h3 className="agent-change-group-heading" />}><span>{title}</span>
        <small>{t('changes.group_count', { count: list.filter(r => r.source === 'agent').length })}</small></AppTooltip>
      {list.map(x => row(x, null))}
    </section>
  return <AppTooltipGroup><div className="agent-tacks agent-changes" role="tabpanel" aria-label={t('agent_panel.tab_changes')}>
    {/* The unreviewed count is the tab's badge; the subtitle, its title. The
        toolbar holds what the list amounts to (+ − ~) and what can act on it,
        while something awaits review. */}
    {toolbar && <div className="agent-activity-toolbar">
      {unreviewed.length > 0 && <ChangeStatsBar stats={stats} />}
      {stale && <AppTooltip label={t(`changes.${stale}_stale`)} render={<span className="agent-changes-stale" role="status" />}>{t(`changes.${stale}_stale_short`)}</AppTooltip>}
      {unreviewed.length > 0 && <span className="agent-changes-actions">
        <AppTooltip label={locked ? t('changes.revert_all_locked') : t('changes.revert_all_hint')}>
          <button type="button" className="agent-changes-revert-all" disabled={busy || locked}
            onClick={() => void settle(revertAllChanges)}><AppIcon icon={Undo2} size="body" />{t('changes.revert_all')}</button></AppTooltip>
        <AppTooltip label={t('changes.approve_all_hint')}>
          <button type="button" className={`agent-changes-approve-all${ready ? ' is-ready' : ''}`} disabled={busy}
            onClick={() => void settle(approveAllChanges)}><AppIcon icon={CheckCheck} size="body" />{t('changes.approve_all')}</button></AppTooltip>
      </span>}
    </div>}
    <RangeBar source="review" hideConfirmed={hideConfirmed} onToggleHideConfirmed={toggleHideConfirmed} />
    <div className="agent-activity-list" ref={list}>
      {!anything && (view
        ? <div className="agent-empty"><p>{t(empty)}</p><p className="agent-empty-subtitle">{t('changes.retention')}</p></div>
        : <p className="agent-empty">{t(empty)}</p>)}
      {visibleSpots.map(spotView)}
      {hideConfirmed && layout.spots.length > 0 && visibleSpots.length === 0 && (
        <p className="agent-changes-end-note agent-changes-filtered-empty">
          <span>{t('changes.spot.all_confirmed_hidden')}</span>{' · '}
          <button type="button" className="agent-changes-still-toggle" onClick={() => setHideConfirmed(false)}>
            {t('changes.spot.show_confirmed_action')}
          </button>
        </p>
      )}
      {otherTimelines.map(g => (
        <section key={`tl-${g.compositionId}`} className="agent-work-group agent-range-other-timeline" data-seen={g.unconfirmed === 0 || undefined}>
          {/* The agent view shows only the film: the way to a Group leaves it. */}
          <button type="button" className="agent-work-heading agent-range-other-timeline-btn" onClick={() => {
            if (!editor) useAgentActivity.setState({ mode: 'editor' })
            openComposition(g.compositionId, null)
          }}>
            <span>
              <strong>{heading(g.compositionId)}</strong>
              <small>{g.unconfirmed > 0
                ? t('changes.spot.other_timeline', { count: g.unconfirmed })
                : t('changes.spot.other_timeline_done', { count: g.total })}</small>
            </span>
            <span className="agent-range-other-timeline-open">
              <span>{t(!editor ? 'changes.spot.open_in_editor' : g.compositionId === rootId ? 'changes.spot.open_film' : 'changes.spot.open_group')}</span>
              <AppIcon icon={ArrowUpRight} size="body" />
            </span>
          </button>
        </section>
      ))}
      {layout.elsewhere
        .filter(g => g.compositionId === null || !otherTimelines.some(o => o.compositionId === g.compositionId))
        .map(g => section(`in-${g.compositionId ?? 'project'}`, heading(g.compositionId), g.rows))}
      {/* The list's end: what it leaves out, each a line rather than a group
          beside the ranges — the agent's changes that play the same (shown
          on asking, nothing in them to watch), the user's own (only
          counted) — then how long the list lasts. */}
      {anything && <div className="agent-changes-end">
        {layout.still.length > 0 && <p className="agent-changes-end-note">
          <span>{t('changes.still_note', { count: layout.still.length })}</span>{' · '}
          <AppTooltip label={t('changes.spot.still_hint')} render={<button type="button" className="agent-changes-still-toggle" aria-expanded={stillShown}
            onClick={() => setStillOpen(!stillShown)} />}>{t(stillShown ? 'changes.still_hide' : 'changes.still_show')}</AppTooltip>
        </p>}
        {stillShown && <div className="agent-change-still">{layout.still.map(x => row(x, null, true))}</div>}
        {layout.structural > 0 && <p className="agent-changes-end-note">{t('changes.structural_note', { count: layout.structural })}</p>}
        {userNote}
        <p className="agent-retention-note agent-list-footnote">{t('changes.retention')}</p>
      </div>}
    </div>
  </div></AppTooltipGroup>
}
