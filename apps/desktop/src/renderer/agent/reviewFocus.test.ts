// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TackView } from '../../shared/agent-activity'
import type { Change, ChangedRange, EntityKey, ReviewView } from '../../shared/review'
import { useAgentActivity } from './activityStore'
import type { AgentActivitySnapshot, AgentWorkSession } from '../../shared/agent-activity'
import { resetReviewForTests, useReview } from './reviewStore'
import {
  EMPTY_FOCUS_PAINT, buildFocusPaint, escapeFocus, focusHiddenTrack, focusRevealScrollLeft, hitBand, hoverRangeTarget, namesRange, orderSteps, rangeKey, rangeStepsIn, resolveRange, selectChange, selectRange, selectTack,
  setReviewFocus, setReviewHover, stepRangeTo, useFocusPaint, useReviewFocus,
  type FocusPaint,
} from './reviewFocus'
import { EMPTY_HIGHLIGHT, rangeMarks } from './reviewHighlight'
import { useProjectStore } from '../state/projectStore'
import { useCompositionAnchorStore } from '../state/compositionAnchorStore'
import { compositionFixture, summaryFixture } from '../testing/summaryFixture'
import { tackGroupKey, tackRowKey } from './expansion'

const S = 1_000_000
const tack = (patch: Partial<TackView> = {}): TackView => ({
  id: 't', session_id: null, connection_id: 'c', client: 'C', activity_id: 'a', author: 'agent', seen_at: null, replies: [], awaiting: 'user', kind: 'note', label: 'L', body: '', status: 'open', created_at: '',
  range: { composition_id: 'root', t_us: 2 * S, end_t_us: 3 * S }, composition_id: 'root', t_us: 2 * S, end_t_us: 3 * S,
  outdated: false, follows: null, ...patch,
})
const change = (patch: Partial<Change> & Pick<Change, 'id'>): Change => ({
  class: 'modified', details: [], composition_id: 'root', ranges: [], ...patch,
})
const changes = [
  change({ id: 'Layer:a', ranges: [{ composition_id: 'root', track_id: null, t_start_us: 0, t_end_us: S }, { composition_id: 'grp', track_id: null, t_start_us: 5 * S, t_end_us: 6 * S }] }),
  change({ id: 'Layer:gone', class: 'removed', ranges: [{ composition_id: 'root', track_id: null, t_start_us: 4 * S, t_end_us: 5 * S }] }),
  change({ id: 'Layer:b', class: 'modified', ranges: [{ composition_id: 'root', track_id: null, t_start_us: 7 * S, t_end_us: 9 * S }] }),
]

/** Resolve a focused change from one list, as the store resolves it from its set. */
const of = (list: readonly Change[]) => (item: { id: string }) => list.find(c => c.id === item.id)

describe('buildFocusPaint', () => {
  it('paints nothing with nothing pointed at', () => {
    expect(buildFocusPaint(null, null, [tack()], of(changes))).toBe(EMPTY_FOCUS_PAINT)
  })

  it('a tack washes its current range and outlines the clip its range follows', () => {
    const focus = { kind: 'tack' as const, id: 't' }
    const p = buildFocusPaint(focus, null, [tack({ follows: { layer_id: 'x', src_us: 0, t_us: 2 * S } })], of(changes))
    expect(p.focus).toBe(focus)
    expect(p.washes).toEqual([{ kind: 'tack', compositionId: 'root', startUs: 2 * S, endUs: 3 * S }])
    expect([...p.layers]).toEqual([['x', 'tack']])
    expect(p.spotlit.size).toBe(0)
  })

  it('a point tack washes one instant; a tack with no place washes nothing', () => {
    expect(buildFocusPaint({ kind: 'tack', id: 't' }, null, [tack({ end_t_us: null })], of([])).washes)
      .toEqual([{ kind: 'tack', compositionId: 'root', startUs: 2 * S, endUs: 2 * S }])
    const p = buildFocusPaint({ kind: 'tack', id: 't' }, null, [tack({ composition_id: null, t_us: null, end_t_us: null, outdated: true })], of([]))
    expect([p.washes, [...p.layers]]).toEqual([[], []])
  })

  it('a change outlines its clips and makes the rest recede, washing nothing but scrolling to every range it has', () => {
    const p = buildFocusPaint({ kind: 'change', source: 'review', id: 'Layer:b' }, null, [], of(changes))
    expect([...p.layers]).toEqual([['b', 'change']])
    expect(p.washes).toEqual([])
    expect(p.reveal).toEqual([{ kind: 'change', compositionId: 'root', startUs: 7 * S, endUs: 9 * S }])
    expect([...p.spotlit]).toEqual(['Layer:b'])
    expect(buildFocusPaint({ kind: 'change', source: 'review', id: 'Layer:a' }, null, [], of(changes)).reveal.map(w => w.compositionId)).toEqual(['root', 'grp'])
  })

  it('a removed change outlines its ghost, not a clip', () => {
    const p = buildFocusPaint({ kind: 'change', source: 'review', id: 'Layer:gone' }, null, [], of(changes))
    expect([[...p.layers], [...p.ghosts]]).toEqual([[], [['Layer:gone', 'change']]])
  })

  it('a hovered change row only outlines, and the focus wins on a clip both name', () => {
    const hover = buildFocusPaint(null, { kind: 'change', source: 'review', id: 'Layer:a' }, [], of(changes))
    expect([[...hover.layers], hover.washes, hover.spotlit.size]).toEqual([[['a', 'hover']], [], 0])
    const both = buildFocusPaint({ kind: 'change', source: 'review', id: 'Layer:a' }, { kind: 'change', source: 'review', id: 'Layer:a' }, [], of(changes))
    expect([...both.layers]).toEqual([['a', 'change']])
    // A hovered tack row has no clip outline: its chip and mini mark read the hover.
    expect([...buildFocusPaint(null, { kind: 'tack', id: 't' }, [tack({ follows: { layer_id: 'x', src_us: 0, t_us: 2 * S } })], of([])).layers]).toEqual([])
  })

  it('a focused move frames where its clips were, on their tracks — only while focused, never a marker', () => {
    const moved = change({ id: 'Layer:m', ranges: [{ composition_id: 'root', track_id: null, t_start_us: 0, t_end_us: S }],
      before_ranges: [{ composition_id: 'root', track_id: 'v2', t_start_us: 3 * S, t_end_us: 4 * S }, { composition_id: 'root', track_id: null, t_start_us: 5 * S, t_end_us: 5 * S }] })
    const list = [...changes, moved]
    expect(buildFocusPaint({ kind: 'change', source: 'review', id: 'Layer:m' }, null, [], of(list)).was)
      .toEqual([{ trackId: 'v2', compositionId: 'root', startUs: 3 * S, endUs: 4 * S }])
    expect(buildFocusPaint(null, { kind: 'change', source: 'review', id: 'Layer:m' }, [], of(list)).was).toEqual([])
    expect(buildFocusPaint({ kind: 'change', source: 'review', id: 'Layer:a' }, null, [], of(list)).was).toEqual([])
  })

  it('a focused removed clip holds its baseline footprint to its lane; a marker\'s, shown by its ghost, only scrolls', () => {
    const gone = change({ id: 'Layer:ripple', class: 'removed', ranges: [],
      before_ranges: [{ composition_id: 'root', track_id: 'v1', t_start_us: 2 * S, t_end_us: 3 * S }] })
    const mark = change({ id: 'Marker:m', class: 'removed', ranges: [],
      before_ranges: [{ composition_id: 'root', track_id: null, t_start_us: 6 * S, t_end_us: 6 * S }] })
    const p = buildFocusPaint({ kind: 'change', source: 'review', id: 'Layer:ripple' }, null, [], of([gone, mark]))
    // Held to the lane the clip was on.
    expect(p.washes).toEqual([{ kind: 'change', compositionId: 'root', startUs: 2 * S, endUs: 3 * S, historical: true, trackId: 'v1' }])
    expect(p.reveal).toEqual(p.washes)
    expect(p.was).toEqual([])
    const m = buildFocusPaint({ kind: 'change', source: 'review', id: 'Marker:m' }, null, [], of([gone, mark]))
    expect([m.washes, m.reveal, [...m.ghosts]]).toEqual([[], [{ kind: 'change', compositionId: 'root', startUs: 6 * S, endUs: 6 * S, historical: true }], [['Marker:m', 'change']]])
    // Hovering a removal's row outlines its ghost only; it washes nothing.
    expect(buildFocusPaint(null, { kind: 'change', source: 'review', id: 'Layer:ripple' }, [], of([gone])).washes).toEqual([])
  })

  it('a modified change\'s baseline place is a frame, never a historical wash', () => {
    const moved = change({ id: 'Layer:m', ranges: [{ composition_id: 'root', track_id: null, t_start_us: 0, t_end_us: S }],
      before_ranges: [{ composition_id: 'root', track_id: 'v1', t_start_us: 3 * S, t_end_us: 4 * S }] })
    const p = buildFocusPaint({ kind: 'change', source: 'review', id: 'Layer:m' }, null, [], of([moved]))
    expect(p.washes.some(w => w.historical)).toBe(false)
  })

  it('a hovered range outlines only the change whose badge named it', () => {
    const r: ChangedRange = { composition_id: 'root', class: 'modified', t_start_us: 0, t_end_us: S, before_start_us: 0, before_end_us: S, source: 'review', change_ids: ['Layer:a', 'Layer:b'] }
    const item = (step: EntityKey | null) => ({ kind: 'range' as const, source: 'review' as const, id: rangeKey(r), range: r, step })
    const heading = buildFocusPaint(null, item(null), [], of(changes))
    expect([[...heading.layers], heading.washes, heading.spotlit.size]).toEqual([[], [], 0])
    expect([...buildFocusPaint(null, item('Layer:a'), [], of(changes)).layers]).toEqual([['a', 'hover']])
  })

  it('focusing a removal never outlines neighbouring changed clips', () => {
    // Layer:after starts where the removed clip's footprint ends, in the same lane.
    const list = [...changes, change({ id: 'Layer:after', ranges: [{ composition_id: 'root', track_id: null, t_start_us: 5 * S, t_end_us: 6 * S }] })]
    const focused = buildFocusPaint({ kind: 'change', source: 'review', id: 'Layer:gone' }, null, [], of(list))
    expect([...focused.layers]).toEqual([])
    expect([...focused.ghosts]).toEqual([['Layer:gone', 'change']])
  })

  it('an item no longer listed paints nothing and recedes nothing', () => {
    const p = buildFocusPaint({ kind: 'change', source: 'review', id: 'Layer:approved' }, null, [tack()], of(changes))
    expect([p.layers.size, p.ghosts.size, p.washes, p.spotlit.size]).toEqual([0, 0, [], 0])
  })
})

describe('useFocusPaint', () => {
  const view = (unreviewed: Change[], baseline = 1): ReviewView => ({
    version: { session: 1, revision: 1, baseline_revision: baseline }, content_revision: 1, has_baseline: true, unreviewed, user: [], user_count: 0, decorations: [], ranges: [],
  })
  beforeEach(() => {
    resetReviewForTests()
    useAgentActivity.setState({ snapshot: null, tab: 'changes' })
    useReviewFocus.setState({ focus: null, hover: null })
  })
  afterEach(() => resetReviewForTests())

  it('follows the focus and the Review view, keeping unchanged parts by identity', () => {
    useReview.getState().apply(view(changes))
    selectChange('Layer:a')
    const first = useFocusPaint.getState()
    expect([...first.layers]).toEqual([['a', 'change']])
    // A view that still lists it with the same footprint: same maps, same washes.
    useReview.getState().apply(view([...changes, change({ id: 'Layer:z' })], 2))
    expect(useFocusPaint.getState().layers).toBe(first.layers)
    expect(useFocusPaint.getState().washes).toBe(first.washes)
    // Approved: the focus goes, and the paint with it.
    useReview.getState().apply(view([], 3))
    expect(useReviewFocus.getState().focus).toBeNull()
    expect(useFocusPaint.getState().layers.size).toBe(0)
  })

  it('carries a fresh focus per select, so a timeline can reveal the same item again', () => {
    useReview.getState().apply(view(changes))
    selectChange('Layer:a')
    const first = useFocusPaint.getState().focus
    selectChange('Layer:a')
    expect(useFocusPaint.getState().focus).not.toBe(first)
    expect(useFocusPaint.getState().focus).toEqual(first)
  })
})

describe('the review focus rule: an item stays while its list shows it', () => {
  const work: AgentWorkSession = { id: 'session', connection_id: 'c', client: 'Client', reason: 'Edit', started_at: '', ended_at: null, end_reason: null, checkpoint_id: 'cp' }
  const snapshot = (revision: number, tacks: TackView[], workspace = 'project'): AgentActivitySnapshot =>
    ({ workspace_id: workspace, revision, session: work, sessions: [work], activities: [], evicted: 0, lock_reason: null, checkpoints: [], tacks })
  const t = (id: string, patch: Partial<TackView> = {}) => tack({ id, session_id: 'session', ...patch })
  const view = (unreviewed: Change[], baseline = 1): ReviewView => ({
    version: { session: 1, revision: 1, baseline_revision: baseline }, content_revision: 1, has_baseline: true, unreviewed, user: [], user_count: 0, decorations: [], ranges: [],
  })
  const focus = () => useReviewFocus.getState().focus
  const hover = () => useReviewFocus.getState().hover
  /** Expand an activity row whose call changed `ids`, its highlight ready. */
  const showActivity = (ids: EntityKey[]) => {
    useAgentActivity.setState({ tab: 'activity' })
    useReview.setState({ activity: { activityId: 'a1', historyIds: ['h1'], effect: 'applied', status: 'ready', reverted: false, count: ids.length,
      highlight: { ...EMPTY_HIGHLIGHT, changes: new Map(ids.map(id => [id, change({ id })])) } } })
  }
  beforeEach(() => {
    resetReviewForTests()
    useAgentActivity.setState({ snapshot: null, tab: 'activity', expanded: {} })
    useReviewFocus.setState({ focus: null, hover: null })
    useAgentActivity.getState().receive(snapshot(1, [t('t1'), t('t2')]))
  })
  afterEach(() => resetReviewForTests())

  it('is one focus for tacks and changes: choosing one kind lets the other go', () => {
    selectTack('t1')
    expect([useAgentActivity.getState().tab, focus()]).toEqual(['tacks', { kind: 'tack', id: 't1' }])
    expect(useAgentActivity.getState().expanded).toMatchObject({ [tackGroupKey('session')]: true, [tackRowKey('t1')]: true })
    selectTack('t2')
    expect(useAgentActivity.getState().expanded[tackRowKey('t1')]).toBeUndefined()
    expect(useAgentActivity.getState().expanded[tackRowKey('t2')]).toBe(true)
    selectChange('Layer:x')
    expect([useAgentActivity.getState().tab, focus()]).toEqual(['changes', { kind: 'change', source: 'review', id: 'Layer:x' }])
  })

  it('makes a fresh focus per select, and keeps the hover object while it names the same row', () => {
    selectTack('t1')
    const first = focus()
    selectTack('t1')
    expect(focus()).toEqual(first)
    expect(focus()).not.toBe(first)
    setReviewHover({ kind: 'tack', id: 't2' })
    const held = hover()
    setReviewHover({ kind: 'tack', id: 't2' })
    expect(hover()).toBe(held)
  })

  it('goes with its tack, and with a new project opening', () => {
    selectTack('t1')
    setReviewHover({ kind: 'tack', id: 't2' })
    useAgentActivity.getState().receive(snapshot(2, [t('t1', { status: 'resolved' }), t('t2')]))
    expect([focus(), hover()]).toEqual([{ kind: 'tack', id: 't1' }, { kind: 'tack', id: 't2' }])
    useAgentActivity.getState().receive(snapshot(3, [t('t2')]))
    expect([focus(), hover()]).toEqual([null, { kind: 'tack', id: 't2' }])
    useAgentActivity.getState().receive(snapshot(4, [t('t2')], 'reopened'))
    expect([focus(), hover()]).toEqual([null, null])
  })

  it('lets go on a tab that does not list it, and drops the hover on any tab switch', () => {
    selectTack('t1')
    setReviewHover({ kind: 'tack', id: 't1' })
    useAgentActivity.setState({ tab: 'activity' })
    expect([focus(), hover()]).toEqual([null, null])
    selectChange('Layer:x')
    useAgentActivity.setState({ tab: 'tacks' })
    expect(focus()).toBeNull()
  })

  it('goes with its change from the Review view, and never focuses one the view does not list', () => {
    useReview.getState().apply(view([change({ id: 'Layer:a' })]))
    selectChange('Layer:a')
    expect(focus()).toEqual({ kind: 'change', source: 'review', id: 'Layer:a' })
    useReview.getState().apply(view([], 2))
    expect(focus()).toBeNull()
    selectChange('Layer:a')
    expect(focus()).toBeNull()
    setReviewFocus({ kind: 'change', source: 'review', id: 'Layer:a' })
    expect(focus()).toBeNull()
    // Structural changes are counted, not listed, and cannot be focused.
    useReview.getState().apply(view([change({ id: 'Layer:piece', structural: true })], 3))
    selectChange('Layer:piece')
    expect(focus()).toBeNull()
  })

  it('focuses a change named on a timeline within a selected call’s highlight, keeping the tab and the highlight', () => {
    useReview.getState().apply(view([change({ id: 'Layer:a' })]))
    showActivity(['Layer:a'])
    selectChange('Layer:a')
    expect([useAgentActivity.getState().tab, focus()]).toEqual(['activity', { kind: 'change', source: 'activity', id: 'Layer:a' }])
    expect(useReview.getState().activity).not.toBeNull()
    // Its paint reads the call's own change, not the Review view's of that entity.
    expect([...useFocusPaint.getState().spotlit]).toEqual(['Layer:a'])
    // The highlight goes (the row collapsed, another row, a tab): so does the focus.
    useReview.setState({ activity: null })
    expect(focus()).toBeNull()
  })

  it('falls back to the Review view for a change the selected call did not make', () => {
    useReview.getState().apply(view([change({ id: 'Layer:b' })]))
    showActivity(['Layer:a'])
    selectChange('Layer:b')
    expect([useAgentActivity.getState().tab, focus()]).toEqual(['changes', { kind: 'change', source: 'review', id: 'Layer:b' }])
    expect(useReview.getState().activity).toBeNull()
  })
})

describe('focusRevealScrollLeft', () => {
  const view = { scrollLeftPx: 1000, viewportPx: 600 }
  it('leaves a range already in view alone', () => {
    expect(focusRevealScrollLeft({ startPx: 1100, endPx: 1500 }, view)).toBeNull()
    expect(focusRevealScrollLeft({ startPx: 1000, endPx: 1600 }, view)).toBeNull()
  })
  it('centres a range that fits, from either side, never past the start', () => {
    expect(focusRevealScrollLeft({ startPx: 3000, endPx: 3200 }, view)).toBe(2800)
    expect(focusRevealScrollLeft({ startPx: 200, endPx: 400 }, view)).toBe(0)
    // Half in view still counts as out: the whole range is what was asked for.
    expect(focusRevealScrollLeft({ startPx: 900, endPx: 1100 }, view)).toBe(700)
  })
  it('shows the start of a range wider than the view, unless the start is on screen', () => {
    expect(focusRevealScrollLeft({ startPx: 3000, endPx: 5000 }, view)).toBe(3000 - 48)
    expect(focusRevealScrollLeft({ startPx: 1200, endPx: 5000 }, view)).toBeNull()
  })
  it('a point is a zero-width range', () => {
    expect(focusRevealScrollLeft({ startPx: 2000, endPx: 2000 }, view)).toBe(1700)
  })
  it('does nothing without a viewport', () => {
    expect(focusRevealScrollLeft({ startPx: 3000, endPx: 3200 }, { scrollLeftPx: 0, viewportPx: 0 })).toBeNull()
  })
})

describe('hitBand', () => {
  const items = [
    { id: 'long', startUs: 0, endUs: 10 * S },
    { id: 'short', startUs: 4 * S, endUs: 6 * S },
    { id: 'point', startUs: 12 * S, endUs: 12 * S },
    { id: 'near', startUs: 12.5 * S, endUs: 12.5 * S },
  ]
  it('names the shortest range holding the moment', () => {
    expect(hitBand(items, 5 * S, 0.2 * S)).toBe('short')
    expect(hitBand(items, 2 * S, 0.2 * S)).toBe('long')
    expect(hitBand(items, 6 * S, 0.2 * S)).toBe('short')
  })
  it('else the nearest point within the slop, else nothing', () => {
    expect(hitBand(items, 12.1 * S, 0.2 * S)).toBe('point')
    expect(hitBand(items, 12.4 * S, 0.2 * S)).toBe('near')
    expect(hitBand(items, 11 * S, 0.2 * S)).toBeNull()
    expect(hitBand([], 0, S)).toBeNull()
  })
})

describe('a changed range as the focus', () => {
  const R = (patch: Partial<ChangedRange> & Pick<ChangedRange, 'change_ids'>): ChangedRange => ({
    composition_id: 'root', class: 'modified', t_start_us: S, t_end_us: 2 * S, before_start_us: S, before_end_us: 2 * S, source: 'review', ...patch,
  })
  const at = (id: EntityKey, start: number) => change({ id, ranges: [{ composition_id: 'root', track_id: 'v1', t_start_us: start, t_end_us: start + S }] })
  // Listed b, a, c by time; the range names a before b.
  const listed = [at('Layer:a', 2 * S), at('Layer:b', S), at('Layer:c', 6 * S)]
  const view = (ranges: ChangedRange[], revision: number, unreviewed: Change[] = listed): ReviewView => ({
    version: { session: 1, revision, baseline_revision: 1 }, content_revision: revision, has_baseline: true, unreviewed, user: [], user_count: 0, decorations: [], ranges,
  })
  const pair = R({ change_ids: ['Layer:a', 'Layer:b'] })
  const focus = () => useReviewFocus.getState().focus
  const range = () => useReviewFocus.getState().range
  // The root on screen: a range is the film's, there while its timeline is.
  let summaryBefore: ReturnType<typeof useProjectStore.getState>['summary']
  beforeEach(() => {
    summaryBefore = useProjectStore.getState().summary
    useProjectStore.setState({ summary: summaryFixture({ root: { id: 'root' }, groups: [compositionFixture({ id: 'grp' })] }) })
    useCompositionAnchorStore.setState({ focusedId: null })
    resetReviewForTests()
    useAgentActivity.setState({ snapshot: null, tab: 'activity', expanded: {} })
    useReviewFocus.setState({ focus: null, hover: null, range: null })
    useReview.getState().apply(view([pair, R({ change_ids: ['Layer:c'], t_start_us: 6 * S, t_end_us: 7 * S })], 1))
  })
  afterEach(() => {
    resetReviewForTests()
    useCompositionAnchorStore.setState({ focusedId: null })
    useProjectStore.setState({ summary: summaryBefore })
  })

  describe('resolveRange', () => {
    it('finds the range sharing the most of its changes, in its composition only', () => {
      const most = R({ change_ids: ['Layer:a', 'Layer:b'], t_start_us: 9 * S, t_end_us: 10 * S })
      const one = R({ change_ids: ['Layer:a'] })
      const elsewhere = R({ change_ids: ['Layer:a', 'Layer:b'], composition_id: 'grp' })
      expect(resolveRange(pair, [one, elsewhere, most])).toBe(most)
    })
    it('breaks a tie by the nearest span, and finds nothing once no range shares a change', () => {
      const near = R({ change_ids: ['Layer:a'], t_start_us: 3 * S, t_end_us: 4 * S })
      const far = R({ change_ids: ['Layer:b'], t_start_us: 8 * S, t_end_us: 9 * S })
      expect(resolveRange(pair, [far, near])).toBe(near)
      expect(resolveRange(pair, [R({ change_ids: ['Layer:c'] })])).toBeNull()
    })
    it('never finds it again by a change every range of its composition lists', () => {
      // Track order and a role's gain are listed by each range they play in:
      // the one left after an undo shares those, not the range's own changes.
      const seen = R({ change_ids: ['Layer:a', 'Composition:root', 'AudioRole:music'] })
      const other = R({ change_ids: ['Layer:c', 'Composition:root', 'AudioRole:music'], t_start_us: 6 * S, t_end_us: 7 * S })
      expect(resolveRange(seen, [other])).toBeNull()
      // A range of nothing else is found by what it lists.
      const order = R({ change_ids: ['Composition:root'] })
      expect(resolveRange(order, [R({ change_ids: ['Composition:root'], t_start_us: 0 })])).not.toBeNull()
    })
  })

  it('steps through its own changes that have a row, in row order', () => {
    const r = R({ change_ids: ['Layer:c', 'Composition:root', 'Layer:a', 'Layer:u'] })
    // Layer:u is the user's own, not listed with the switch off.
    expect(rangeStepsIn(r, 'review', ['Layer:a', 'Layer:b', 'Layer:c'])).toEqual(['Layer:a', 'Layer:c'])
    expect(rangeStepsIn(r, 'activity', [])).toEqual(['Layer:c', 'Composition:root', 'Layer:a', 'Layer:u'])
  })

  it('stays focused under a walk whichever tab the panel shows, and through a tab switch', () => {
    useAgentActivity.setState({ tab: 'tacks' })
    selectRange(pair, null, false)
    expect(useAgentActivity.getState().tab).toBe('tacks')
    expect(focus()).toMatchObject({ kind: 'range', source: 'review' })
    useAgentActivity.setState({ tab: 'activity' })
    expect(focus()).toMatchObject({ kind: 'range', source: 'review' })
  })

  it('goes when the timeline on screen is another composition', () => {
    selectRange(pair)
    useCompositionAnchorStore.setState({ focusedId: 'grp' })
    expect([focus(), range()]).toEqual([null, null])
  })

  it('is focused from its list and shown in the Changes tab', () => {
    selectRange(pair)
    expect(useAgentActivity.getState().tab).toBe('changes')
    expect(focus()).toMatchObject({ kind: 'range', source: 'review', id: rangeKey(pair), step: null })
  })

  it('survives a recompute that moves it, as the same select — and goes with its changes', () => {
    selectRange(pair)
    const held = focus()
    const moved = R({ change_ids: ['Layer:a', 'Layer:b'], t_start_us: 3 * S, t_end_us: 5 * S })
    useReview.getState().apply(view([R({ change_ids: ['Layer:c'], t_start_us: S, t_end_us: 2 * S }), moved], 2))
    // Same focus object: a commit is not a fresh select, so no timeline re-reveals.
    expect(focus()).toBe(held)
    expect(range()).toBe(moved)
    expect(useFocusPaint.getState().washes).toEqual([{ kind: 'change', compositionId: 'root', startUs: 3 * S, endUs: 5 * S }])
    useReview.getState().apply(view([R({ change_ids: ['Layer:c'] })], 3))
    expect([focus(), range()]).toEqual([null, null])
  })

  it('paints its span and every clip it lists, and makes the rest recede', () => {
    selectRange(pair)
    const p = useFocusPaint.getState()
    expect([...p.layers].sort()).toEqual([['a', 'change'], ['b', 'change']])
    expect([...p.spotlit].sort()).toEqual(['Layer:a', 'Layer:b'])
    expect(p.washes).toEqual([{ kind: 'change', compositionId: 'root', startUs: S, endUs: 2 * S }])
  })

  it('points at one of its changes with the range kept as context, and back', () => {
    selectRange(pair)
    stepRangeTo('Layer:b')
    expect(focus()).toMatchObject({ kind: 'range', step: 'Layer:b' })
    // Stepped: that change is focused over a fainter wash of the range.
    const p = useFocusPaint.getState()
    expect([...p.layers]).toEqual([['b', 'change']])
    expect([...p.spotlit]).toEqual(['Layer:b'])
    expect(p.washes[0]).toEqual({ kind: 'change', compositionId: 'root', startUs: S, endUs: 2 * S, context: true })
    stepRangeTo(null)
    expect(focus()).toMatchObject({ kind: 'range', step: null })
  })

  it('orders steps by the rows that list them, unlisted ones last', () => {
    expect(orderSteps(['Layer:a', 'Layer:x', 'Layer:b'], ['Layer:b', 'Layer:c', 'Layer:a'])).toEqual(['Layer:b', 'Layer:a', 'Layer:x'])
  })

  it('Esc steps back to the whole range, then lets go', () => {
    selectRange(pair, 'Layer:a')
    escapeFocus()
    expect(focus()).toMatchObject({ kind: 'range', step: null })
    escapeFocus()
    expect(focus()).toBeNull()
  })

  it('a stepped change the range no longer holds falls back to the whole range', () => {
    selectRange(pair, 'Layer:b')
    const narrowed = R({ change_ids: ['Layer:a'] })
    useReview.getState().apply(view([narrowed], 2))
    expect(focus()).toMatchObject({ kind: 'range', step: null })
    expect(range()).toBe(narrowed)
  })

  it('stays with a selected call\'s ranges in the Activity tab, and goes with a tab switch', () => {
    const own = R({ change_ids: ['Layer:a'], t_start_us: 4 * S, t_end_us: 5 * S })
    useAgentActivity.setState({ tab: 'activity' })
    useReview.setState({ activity: { activityId: 'a1', historyIds: ['h1'], effect: 'applied', status: 'ready', reverted: false, count: 1,
      highlight: { ...EMPTY_HIGHLIGHT, changes: new Map([['Layer:a', listed[0]!]]), ranges: rangeMarks([own]) } } })
    selectRange(own)
    expect(useAgentActivity.getState().tab).toBe('activity')
    expect(focus()).toMatchObject({ kind: 'range', source: 'activity' })
    useAgentActivity.setState({ tab: 'tacks' })
    expect(focus()).toBeNull()
  })
})

describe('the ranges an item points at', () => {
  const R = (patch: Partial<ChangedRange> & Pick<ChangedRange, 'change_ids'>): ChangedRange => ({
    composition_id: 'root', class: 'modified', t_start_us: S, t_end_us: 2 * S, before_start_us: S, before_end_us: 2 * S, source: 'review', ...patch,
  })
  // "a" is split further on: its left half plays here the same, "b" makes it differ.
  const passed = R({ change_ids: ['Layer:a', 'Layer:b'], same_ids: ['Layer:a'] })
  const made = R({ change_ids: ['Layer:a'], t_start_us: 4 * S, t_end_us: 5 * S })
  const change = (id: string) => ({ kind: 'change' as const, id })

  it('a change names the ranges it makes differ, never one it only plays in', () => {
    expect([passed, made].map(r => namesRange(change('Layer:a'), r))).toEqual([false, true])
    expect(namesRange(change('Layer:b'), passed)).toBe(true)
  })
  it('a shared kind names every range it plays in, as it makes each differ', () => {
    const gain = 'AudioRole:music' as EntityKey
    expect([R({ change_ids: ['Layer:a', gain] }), R({ change_ids: ['Layer:a'] })].map(r => namesRange(change(gain), r))).toEqual([true, false])
  })
  it('a range names itself by its key, a tack none', () => {
    expect([made, passed].map(r => namesRange({ kind: 'range', id: rangeKey(made) }, r))).toEqual([true, false])
    expect(namesRange({ kind: 'tack', id: 't' }, made)).toBe(false)
    expect(namesRange(null, made)).toBe(false)
  })
  it('a hovered change of the open range points at none; any other hover stays', () => {
    const row = { kind: 'change' as const, source: 'review' as const, id: 'Layer:a' }
    expect(hoverRangeTarget(row, made)).toBeNull()
    expect(hoverRangeTarget(row, passed)).toBe(row)
    expect(hoverRangeTarget(row, null)).toBe(row)
    const badge = { kind: 'range' as const, source: 'review' as const, id: rangeKey(made), range: made, step: 'Layer:a' as EntityKey }
    expect(hoverRangeTarget(badge, made)).toBe(badge)
  })
})

describe('focusHiddenTrack', () => {
  const paint = (over: Partial<FocusPaint>): FocusPaint => ({ ...EMPTY_FOCUS_PAINT, focus: { kind: 'change', source: 'review', id: 'Layer:a' }, ...over })
  const tracks: Record<string, string> = { a: 'shown', b: 'hidden-1' }
  const hidden = (id: string) => id.startsWith('hidden')
  it('names the hidden lane of a clip it outlines, a ghost it draws or an old place it marks, in that order', () => {
    expect(focusHiddenTrack(paint({ layers: new Map([['a', 'change'], ['b', 'change']]) }), id => tracks[id], hidden)).toBe('hidden-1')
    expect(focusHiddenTrack(paint({ washes: [{ kind: 'change', compositionId: 'c', startUs: 0, endUs: 1, historical: true, trackId: 'hidden-2' }] }), id => tracks[id], hidden)).toBe('hidden-2')
    expect(focusHiddenTrack(paint({ was: [{ trackId: 'hidden-3', compositionId: 'c', startUs: 0, endUs: 1 }] }), id => tracks[id], hidden)).toBe('hidden-3')
  })
  it('names none for a range as a whole or a tack, but the change stepped to in a range', () => {
    const range = { composition_id: 'c', class: 'modified', t_start_us: 0, t_end_us: 1, before_start_us: 0, before_end_us: 1, source: 'review', change_ids: ['Layer:b'] } as ChangedRange
    const layers = new Map([['b', 'change' as const]])
    expect(focusHiddenTrack(paint({ focus: { kind: 'range', source: 'review', id: 'r', range, step: null }, layers }), id => tracks[id], hidden)).toBeNull()
    expect(focusHiddenTrack(paint({ focus: { kind: 'tack', id: 't' }, layers }), id => tracks[id], hidden)).toBeNull()
    expect(focusHiddenTrack(paint({ focus: { kind: 'range', source: 'review', id: 'r', range, step: 'Layer:b' }, layers }), id => tracks[id], hidden)).toBe('hidden-1')
  })
  it('names none when every mark shows, or for a hover', () => {
    expect(focusHiddenTrack(paint({ layers: new Map([['a', 'change']]) }), id => tracks[id], hidden)).toBeNull()
    expect(focusHiddenTrack(paint({ layers: new Map([['b', 'hover']]) }), id => tracks[id], hidden)).toBeNull()
  })
})
