// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import i18n from '../i18n'
import type { Change, ChangedRange, ReviewView } from '../../shared/review'
import type { LayerSummary, TrackSummary } from '../ipc'
import type { AgentActivitySnapshot } from '../../shared/agent-activity'
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), jump: vi.fn(), reveal: vi.fn(() => true), listeners: new Map<string, (e: { payload: unknown }) => void>() }))
vi.mock('@/bridge/ipc', () => ({ invoke: mocks.invoke }))
vi.mock('@/bridge/events', () => ({ listen: vi.fn(async (name: string, fn: (e: { payload: unknown }) => void) => { mocks.listeners.set(name, fn); return () => { mocks.listeners.delete(name) } }) }))
vi.mock('../state/navigation', async (importActual) => ({
  ...await importActual<typeof import('../state/navigation')>(), jumpToTimeUs: mocks.jump, revealLayerWithoutSeek: mocks.reveal,
}))
vi.mock('../settings/AgentSection', () => ({ AgentSection: () => null }))
import { AgentPanel } from './AgentPanel'
import { useAgentActivity } from './activityStore'
import { refreshReview, resetReviewForTests, useReview } from './reviewStore'
import { useProjectStore } from '../state/projectStore'
import { ROOT_ID, compositionFixture, summaryFixture } from '../testing/summaryFixture'
import { rangeKey, selectChange, selectRange, useReviewFocus } from './reviewFocus'
import { openComposition, useCompositionAnchorStore } from '../state/compositionAnchorStore'
import { setPlayheadTimeUs } from '../state/playheadStore'
import { closeTackCompose, useTackComposeStore } from './tackCompose'

const S = 1_000_000
const clip = (id: string, label: string, s: number, e: number): LayerSummary => ({
  id, label, t_start_us: s, t_end_us: e, kind: 'Color', color_hint: '#448', enabled: true, locked: false,
  params: { kind: 'Color', color: { mode: 'Static', value: { r: 0, g: 0, b: 0, a: 1 } }, width: 1920, height: 1080 }, effects: [],
})
const track = (id: string, layers: LayerSummary[]): TrackSummary => ({ id, kind: 'Video', label: 'V1', enabled: true, locked: false, muted: false, solo: false, role: null, transient: true, layers })
const change = (patch: Partial<Change> & Pick<Change, 'id'>): Change => ({
  class: 'added', details: [], composition_id: ROOT_ID, ranges: [], ...patch,
})
const range = (s: number, e: number, composition_id = ROOT_ID) => [{ composition_id, track_id: null, t_start_us: s, t_end_us: e }]

const unreviewed: Change[] = [
  change({ id: 'Layer:late', class: 'modified', ranges: range(8 * S, 9 * S),
    details: [{ type: 'time', field: 'end', from_us: 3_200_000, to_us: 2 * S }, { type: 'params', keys: ['opacity', 'x'] }] }),
  change({ id: 'Layer:early', ranges: range(1 * S, 2 * S) }),
  change({ id: 'Layer:inner', class: 'removed', composition_id: 'grp', ranges: range(0, S, 'grp') }),
  change({ id: 'Layer:a', class: 'modified', ranges: range(3 * S, 7 * S),
    details: [{ type: 'time', field: 'start', from_us: 5_400_000, to_us: 3 * S }] }),
]
const mine: Change[] = [change({ id: 'Layer:mine', class: 'modified', ranges: range(5 * S, 6 * S) })]
const view = (baseline: number, list = unreviewed, user = mine): ReviewView => ({
  version: { session: 1, revision: 1, baseline_revision: baseline }, content_revision: 1, has_baseline: true, unreviewed: list, user, user_count: user.length, decorations: [], ranges: [],
})
/** Main lists a user change only where a listed range names it. */
const served = (v: ReviewView): ReviewView => ({ ...v, user: v.user.filter(c => v.ranges.some(r => r.change_ids.includes(c.id))) })
/** A range where the agent's A and the user's own change play together. */
const mixed: ChangedRange = { composition_id: ROOT_ID, class: 'modified', t_start_us: 5 * S, t_end_us: 6 * S, before_start_us: 5 * S, before_end_us: 6 * S,
  source: 'review', change_ids: ['Layer:a', 'Layer:mine'], includes_user: true }
const calls = (channel: string) => mocks.invoke.mock.calls.filter(([c]) => c === channel).map(([, args]) => args)
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)) })

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  resetReviewForTests()
  mocks.listeners.clear(); mocks.jump.mockReset(); mocks.reveal.mockReset().mockReturnValue(true)
  mocks.invoke.mockReset().mockImplementation(async (channel: string) =>
    channel === 'review_view' ? served(view(1))
      : channel === 'review_approve_all' || channel === 'review_revert_all' ? { applied: true, view: served(view(2, [])) } : { available: true, url: '', connections: [] })
  useProjectStore.getState().apply(summaryFixture({
    root: { tracks: [track('t1', [clip('late', 'Late clip', 8 * S, 9 * S), clip('early', 'Early clip', S, 2 * S)])] },
    groups: [compositionFixture({ id: 'grp', label: 'Intro', tracks: [track('gt', [])] })],
  }))
  useAgentActivity.setState({ snapshot: null, ready: true, tab: 'changes', expanded: {}, mode: 'editor' })
  openComposition(ROOT_ID, null)
  useReviewFocus.setState({ focus: null, hover: null })
})
afterEach(() => { cleanup(); resetReviewForTests() })

const rows = () => [...document.querySelectorAll<HTMLElement>('[data-change-id]')]
/** The text of the app tooltip that `trigger` opens when the pointer rests on
 *  it; the pointer leaves again after. A wrapped button's trigger is its box. */
const tooltipOf = async (trigger: Element): Promise<string> => {
  fireEvent.pointerEnter(trigger, { pointerType: 'mouse' }); fireEvent.mouseEnter(trigger); fireEvent.mouseMove(trigger)
  let text = ''
  await vi.waitFor(() => { text = document.querySelector('.app-tooltip[data-open]')?.textContent ?? ''; expect(text).not.toBe('') })
  fireEvent.pointerLeave(trigger, { pointerType: 'mouse' }); fireEvent.mouseLeave(trigger)
  await vi.waitFor(() => expect(document.querySelector('.app-tooltip[data-open]')).toBeNull())
  return text
}
/** Show the changes that play the same, hidden by default; with no range in
 *  a fixture, every row of the timeline is there. */
const stillToggle = () => document.querySelector<HTMLButtonElement>('.agent-changes-end .agent-changes-still-toggle')
const openStill = () => {
  const toggle = stillToggle()
  if (toggle?.getAttribute('aria-expanded') === 'false') fireEvent.click(toggle)
}
/** The toolbar's text past its diff stat: the notes and the actions. */
const toolbarControls = () => [...document.querySelector('.agent-changes .agent-activity-toolbar')!.children]
  .filter(e => !e.classList.contains('agent-changes-stats')).map(e => e.textContent).join('')

describe('AgentPanel Changes tab', () => {
  it('is the third tab with an unreviewed badge; this timeline\'s rows first, in timeline order, then other timelines\'', async () => {
    render(<AgentPanel editor />)
    await flush()
    expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual(['Activity', 'Tacks', 'Changes4'])
    // The badge is the count; the toolbar holds what acts (its stat counts
    // ranges, and none is here). The subtitle (the tab's title) does not
    // repeat over the list.
    expect(document.querySelector('.agent-changes .agent-activity-toolbar')!.firstElementChild!.classList.contains('agent-changes-actions')).toBe(true)
    expect(toolbarControls()).toBe('Revert allApprove all')
    // The user's own changes are a note after the list, before its footnote:
    // they need no review, and Revert all would take them back too.
    const note = document.querySelector<HTMLElement>('.agent-changes-user-note')!
    expect(note.textContent).toBe(i18n.t('changes.user_note', { count: 1 }))
    expect(note.querySelector('button')).toBeNull()
    expect(note.nextElementSibling!.classList.contains('agent-list-footnote')).toBe(true)
    expect(screen.queryByText(i18n.t('changes.subtitle'))).toBeNull()
    expect(screen.getByRole('tab', { name: /Changes/ }).title).toBe(i18n.t('changes.subtitle'))
    // No changed range here: the Group's rows are a section; this
    // timeline's change no playback, so they are a line at the list's end,
    // not a group beside the sections, shown on asking.
    const groups = [...document.querySelectorAll('.agent-change-group-heading > span')].map(e => e.textContent)
    expect(groups).toEqual(['Intro'])
    const end = document.querySelector<HTMLElement>('.agent-changes-end')!
    expect([...end.querySelectorAll('.agent-changes-end-note')].map(p => p.textContent))
      .toEqual(['3 changes don\'t change playback · Show', i18n.t('changes.user_note', { count: 1 })])
    expect(stillToggle()!.getAttribute('aria-expanded')).toBe('false')
    expect(rows().map(r => r.dataset.changeId)).toEqual(['Layer:inner'])
    openStill()
    expect(stillToggle()!.textContent).toBe('Hide')
    expect(rows().map(r => r.dataset.changeId)).toEqual(['Layer:inner', 'Layer:early', 'Layer:a', 'Layer:late'])
    const [inner, early, shift, late] = rows()
    // The class leads the title's line, not a column of its own.
    expect(within(early!).getByText('Added').parentElement!.textContent).toBe('AddedEarly clip')
    expect(within(early!).getByText('Early clip')).toBeTruthy()
    expect(within(shift!).getByText('Clip')).toBeTruthy()
    expect(shift!.textContent).toContain('Start 5.4 → 3.0 s')
    expect(late!.textContent).toContain('End 3.2 → 2.0 s · Opacity, Position X')
    // A removed clip has no current name: its kind stands in.
    expect(within(inner!).getByText('Removed')).toBeTruthy()
    expect(within(inner!).getAllByText(/^Clip/).length).toBeGreaterThan(0)
  })

  it('settles the list as a whole: rows carry no approve; approve-all empties the tab in one update', async () => {
    render(<AgentPanel editor />)
    await flush()
    expect(rows().every(r => within(r).queryByRole('button', { name: /Approve/ }) === null)).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Approve all' }))
    await flush()
    expect(calls('review_approve_all')).toEqual([{ version: { session: 1, revision: 1, baseline_revision: 1 } }])
    expect(rows()).toHaveLength(0)
    expect(useReview.getState().highlight.layers.size).toBe(0)
    const empty = document.querySelector<HTMLElement>('.agent-changes .agent-empty')!
    expect(within(empty).getByText('Nothing to review.')).toBeTruthy()
    // Empty, the list is one block: the message, then the retention note — no footnote below it.
    expect(within(empty).getByText(i18n.t('changes.retention'))).toBeTruthy()
    expect(within(empty).queryByText(i18n.t('changes.subtitle'))).toBeNull()
    expect(document.querySelector('.agent-changes .agent-list-footnote')).toBeNull()
    // Nothing awaits review: the toolbar leaves, and with Revert all gone the
    // note on what it would take back of the user's own goes too.
    expect(document.querySelector('.agent-changes .agent-activity-toolbar')).toBeNull()
    expect(document.querySelector('.agent-changes-user-note')).toBeNull()
  })

  it('revert all names the held view and empties the tab; it waits while history is locked', async () => {
    render(<AgentPanel editor />)
    await flush()
    const revert = screen.getByRole('button', { name: 'Revert all' })
    expect(await tooltipOf(revert.parentElement!)).toBe('Revert every change in the list. Your own edits since go too. Undo brings them back.')
    act(() => useAgentActivity.setState({ snapshot: {
      workspace_id: 'w', revision: 1, session: null, sessions: [], activities: [], evicted: 0, lock_reason: 'agent at work', checkpoints: [], tacks: [],
    } as AgentActivitySnapshot }))
    expect(revert).toHaveProperty('disabled', true)
    // A disabled button has no pointer events: its box still says why.
    expect(await tooltipOf(revert.parentElement!)).toBe('History is locked — unlock it to revert')
    act(() => useAgentActivity.setState({ snapshot: { ...useAgentActivity.getState().snapshot!, lock_reason: null } }))
    expect(revert).toHaveProperty('disabled', false)
    fireEvent.click(revert)
    await flush()
    expect(calls('review_revert_all')).toEqual([{ version: { session: 1, revision: 1, baseline_revision: 1 } }])
    expect(rows()).toHaveLength(0)
  })

  it('lists a user change only under a range that names it, marked as the user\'s', async () => {
    render(<AgentPanel editor />)
    await flush()
    openStill()
    // Played on its own, it needs no review: counted under the list, not listed.
    expect(document.querySelector('[data-source="user"]')).toBeNull()
    mocks.invoke.mockImplementation(async (channel: string) => channel === 'review_view' ? served({ ...view(2), ranges: [mixed] }) : { available: true, url: '', connections: [] })
    await act(async () => { await refreshReview() })
    act(() => selectRange(mixed))
    fireEvent.click(document.querySelector<HTMLButtonElement>('.agent-range-spot-expand')!)
    const user = document.querySelector<HTMLElement>('[data-source="user"]')!
    expect(user.dataset.changeId).toBe('Layer:mine')
    expect(user.dataset.inRange).toBe('true')
    expect(within(user).getByText('You')).toBeTruthy()
    // With one unconfirmed range, the Changes badge tracks unconfirmed ranges.
    expect(screen.getByRole('tab', { name: /Changes/ }).textContent).toBe('Changes1')
  })

  it('counts no figure where no range is: what plays the same has nothing to watch', async () => {
    render(<AgentPanel editor />)
    await flush()
    expect(document.querySelector('.agent-changes-stats')).toBeNull()
    expect(screen.getByRole('button', { name: 'Approve all' })).toBeTruthy()
  })

  it('an approval made after the list changed approves nothing and says so in the toolbar', async () => {
    render(<AgentPanel editor />)
    await flush()
    openStill()
    const fresh = { ...view(1, [...unreviewed, change({ id: 'Layer:new', ranges: range(0, S) })], []), version: { session: 1, revision: 2, baseline_revision: 1 } }
    mocks.invoke.mockImplementation(async (channel: string) => channel === 'review_approve_all' ? { applied: false, view: fresh } : fresh)
    fireEvent.click(screen.getByRole('button', { name: 'Approve all' }))
    await flush()
    expect(rows()).toHaveLength(5)
    const note = screen.getByText('Nothing approved: the list changed')
    expect(note.getAttribute('role')).toBe('status')
    expect(await tooltipOf(note)).toBe('The changes were updated — review again. Nothing was approved.')
    expect(note.parentElement!.classList.contains('agent-activity-toolbar')).toBe(true)
    expect(note.nextElementSibling?.textContent).toBe('Revert allApprove all')
    // An approval that applies clears it.
    mocks.invoke.mockImplementation(async (channel: string) => channel === 'review_approve_all' ? { applied: true, view: view(4, []) } : fresh)
    fireEvent.click(screen.getByRole('button', { name: 'Approve all' }))
    await flush()
    expect(screen.queryByText('Nothing approved: the list changed')).toBeNull()
  })

  it('locates in the editor only: reveals the clip and seeks to its footprint', async () => {
    const first = render(<AgentPanel />)
    await flush()
    openStill()
    expect(rows()).toHaveLength(4)
    expect(screen.queryByRole('button', { name: 'Locate on the timeline' })).toBeNull()
    first.unmount()
    render(<AgentPanel editor />)
    await flush()
    openStill()
    fireEvent.click(within(rows().find(r => r.dataset.changeId === 'Layer:early')!).getByRole('button', { name: 'Locate on the timeline' }))
    expect(mocks.reveal).toHaveBeenCalledWith('early')
    expect(mocks.jump).toHaveBeenCalledWith(S)
  })

  it('labels and locates a removed entity at its baseline position without claiming a current range', async () => {
    const removed = change({ id: 'Layer:gone', class: 'removed', ranges: [],
      before_ranges: [{ composition_id: ROOT_ID, track_id: 'v1', t_start_us: 4 * S, t_end_us: 5 * S }] })
    mocks.invoke.mockImplementation(async (channel: string) => channel === 'review_view' ? view(1, [removed], []) : { available: true, url: '', connections: [] })
    render(<AgentPanel editor />)
    await flush()
    openStill()
    const line = rows()[0]!.querySelector<HTMLElement>('.agent-change-copy > small')!
    expect(line.textContent).toContain('Baseline position 4.0 – 5.0 s')
    expect(await tooltipOf(line)).toBe('00:00:04:00 – 00:00:05:00')
    fireEvent.click(within(rows()[0]!).getByRole('button', { name: 'Locate on the timeline' }))
    expect(mocks.jump).toHaveBeenCalledWith(4 * S)
    expect(mocks.reveal).not.toHaveBeenCalled()
  })

  it('names a removed entity by its baseline name, says a track is one, and gives no second notation for both edges', async () => {
    const list = [
      change({ id: 'Layer:gone', class: 'removed', ranges: [], before_name: 'Interview take 3',
        before_ranges: [{ composition_id: ROOT_ID, track_id: 't1', t_start_us: 4 * S, t_end_us: 5 * S }] }),
      change({ id: 'Layer:nameless', class: 'removed', ranges: [] }),
      change({ id: 'Track:gt', composition_id: 'grp' }),
      change({ id: 'Layer:early', class: 'modified', ranges: range(S, 2 * S),
        details: [{ type: 'time', field: 'start', from_us: 3 * S, to_us: S }, { type: 'time', field: 'end', from_us: 4 * S, to_us: 2 * S }] }),
      change({ id: 'Layer:trimmed', class: 'modified', ranges: range(2.5 * S, 4 * S),
        details: [{ type: 'time', field: 'start', from_us: 2 * S, to_us: 2.5 * S }, { type: 'trim', side: 'start', delta_us: -0.5 * S }] }),
    ]
    // Both edited clips play differently: their lines carry no weight note.
    const plays: ChangedRange = { composition_id: ROOT_ID, class: 'modified', t_start_us: S, t_end_us: 4 * S, before_start_us: 2 * S, before_end_us: 4 * S,
      source: 'review', change_ids: ['Layer:early', 'Layer:trimmed'] }
    mocks.invoke.mockImplementation(async (channel: string) => channel === 'review_view' ? { ...view(1, list, []), ranges: [plays] } : { available: true, url: '', connections: [] })
    render(<AgentPanel editor />)
    await flush()
    openStill()
    act(() => selectRange(plays))
    fireEvent.click(document.querySelector<HTMLButtonElement>('.agent-range-spot-expand')!)
    const row = (id: string) => document.querySelector<HTMLElement>(`[data-change-id="${id}"]`)!
    const title = (id: string) => row(id).querySelector('.agent-change-title')!.textContent
    expect(title('Layer:gone')).toBe('Interview take 3')
    expect(title('Layer:nameless')).toBe('Clip')
    expect(title('Track:gt')).toBe('Track “V1”')
    expect(row('Layer:early').querySelector('.agent-change-copy > small')!.textContent).toBe('Start 3.0 → 1.0 s · End 4.0 → 2.0 s')
    // One edge told: the place in the same seconds, the timecode only as the tooltip.
    const trimmed = row('Layer:trimmed').querySelector<HTMLElement>('.agent-change-copy > small')!
    expect(trimmed.textContent).toBe('Cut 0.5 s from the start · Now 2.5 – 4.0 s')
    expect(await tooltipOf(trimmed)).toBe('00:00:02:15 – 00:00:04:00')
  })

  it('a row click focuses its change without seeking; a second click lets it go; hover names it', async () => {
    render(<AgentPanel editor />)
    await flush()
    openStill()
    const early = rows().find(r => r.dataset.changeId === 'Layer:early')!
    fireEvent.mouseEnter(early)
    expect(useReviewFocus.getState().hover).toEqual({ kind: 'change', source: 'review', id: 'Layer:early' })
    fireEvent.mouseLeave(early)
    expect(useReviewFocus.getState().hover).toBeNull()
    const main = within(early).getByRole('button', { name: /Early clip/ })
    fireEvent.click(main)
    expect(useReviewFocus.getState().focus).toEqual({ kind: 'change', source: 'review', id: 'Layer:early' })
    expect([early.dataset.selected, main.getAttribute('aria-pressed')]).toEqual(['true', 'true'])
    expect(mocks.jump).not.toHaveBeenCalled()
    expect(mocks.reveal).not.toHaveBeenCalled()
    fireEvent.click(main)
    expect(useReviewFocus.getState().focus).toBeNull()
  })

  it('an approved change takes the focus and the hover with it; one still listed keeps them', async () => {
    render(<AgentPanel editor />)
    await flush()
    act(() => useReviewFocus.setState({ focus: { kind: 'change', source: 'review', id: 'Layer:early' }, hover: { kind: 'change', source: 'review', id: 'Layer:late' } }))
    act(() => { useReview.getState().apply(view(2, unreviewed.filter(c => c.id !== 'Layer:late'))) })
    expect(useReviewFocus.getState()).toMatchObject({ focus: { kind: 'change', source: 'review', id: 'Layer:early' }, hover: null })
    mocks.invoke.mockImplementation(async (channel: string) => channel === 'review_approve_all' ? { applied: true, view: view(3, []) } : view(2))
    fireEvent.click(screen.getByRole('button', { name: 'Approve all' }))
    await flush()
    expect(useReviewFocus.getState().focus).toBeNull()
  })

  it('a user change stays focusable only while a range names it', async () => {
    render(<AgentPanel editor />)
    await flush()
    act(() => { useReview.getState().apply(served({ ...view(2), ranges: [mixed] })) })
    act(() => selectChange('Layer:mine'))
    expect(useReviewFocus.getState().focus).toEqual({ kind: 'change', source: 'review', id: 'Layer:mine' })
    act(() => { useReview.getState().apply(served(view(3))) })
    expect(useReviewFocus.getState().focus).toBeNull()
  })

  it('lists each changed entity independently', async () => {
    const moved = change({ id: 'Layer:next', class: 'modified',       details: [{ type: 'time', field: 'start', from_us: 4 * S, to_us: 3 * S }], ranges: range(3 * S, 4 * S) })
    mocks.invoke.mockImplementation(async (channel: string) => channel === 'review_view' ? view(1, [...unreviewed, moved], []) : { available: true, url: '', connections: [] })
    render(<AgentPanel editor />)
    await flush()
    openStill()
    expect(rows().map(r => r.dataset.changeId)).toContain('Layer:next')
    expect(rows().find(r => r.dataset.changeId === 'Layer:next')!.textContent).toContain('Start 4.0 → 3.0 s')
  })


  it('a row the film shows less loudly says so after its line', async () => {
    const changed = (s0: number, e0: number, ids: string[], only?: 'sync'): ChangedRange => ({ composition_id: ROOT_ID, class: 'modified', t_start_us: s0, t_end_us: e0,
      before_start_us: s0, before_end_us: e0, source: 'review', change_ids: ids as ChangedRange['change_ids'], ...(only ? { only, sync_offset_us: 2 * S } : {}) })
    const loud = changed(0, 5 * S, ['Layer:early', 'Layer:inner']), sync = changed(5 * S, 9 * S, ['Layer:late'], 'sync')
    mocks.invoke.mockImplementation(async (channel: string) => channel === 'review_view'
      ? { ...view(1, unreviewed, []), ranges: [loud, sync] }
      : { available: true, url: '', connections: [] })
    render(<AgentPanel editor />)
    await flush()
    openStill()
    const notes = () => Object.fromEntries(rows().map(r => [r.dataset.changeId, [r.dataset.reviewWeight, r.querySelector('.agent-change-weight')?.textContent ?? null]]))
    // Closed ranges show no rows: only the one no range lists, which plays the
    // same — under a heading that says so, so its line does not repeat it.
    expect(notes()).toEqual({ 'Layer:a': ['quiet', null] })
    const expands = [...document.querySelectorAll<HTMLButtonElement>('.agent-range-spot-expand')]
    fireEvent.click(expands[0]!)
    expect(notes()).toMatchObject({ 'Layer:early': ['full', null], 'Layer:inner': ['full', null] })
    fireEvent.click(expands[1]!)
    expect(notes()).toMatchObject({ 'Layer:late': ['soft', ' · out of sync only'] })
  })

  it('an agent row names the work session that last edited it; a user row does not', async () => {
    mocks.invoke.mockImplementation(async (channel: string) => channel === 'review_view' ? served({ ...view(1), ranges: [mixed] }) : { available: true, url: '', connections: [] })
    const op = (id: string, session_id: string, started_at: string, ids: string[]) => ({
      id, session_id, kind: 'operation', started_at, affected: ids.map(x => ({ kind: 'Layer', id: x })),
    })
    useAgentActivity.setState({ snapshot: {
      workspace_id: 'w', revision: 1, session: null, evicted: 0, lock_reason: null, checkpoints: [], tacks: [],
      sessions: [{ id: 's1', reason: 'Tighten the intro' }, { id: 's2', reason: 'Fix the outro' }],
      activities: [op('a1', 's1', '2026-10-14T10:00:00Z', ['early', 'mine']), op('a2', 's2', '2026-10-14T11:00:00Z', ['late'])],
    } as unknown as AgentActivitySnapshot })
    render(<AgentPanel editor />)
    await flush()
    openStill()
    act(() => selectRange(mixed))
    fireEvent.click(document.querySelector<HTMLButtonElement>('.agent-range-spot-expand')!)
    const from = (id: string) => rows().find(r => r.dataset.changeId === id)!.querySelector('.agent-change-from')?.textContent ?? null
    expect(from('Layer:early')).toBe('From: Tighten the intro')
    expect(from('Layer:late')).toBe('From: Fix the outro')
    expect(from('Layer:inner')).toBeNull()
    expect(from('Layer:mine')).toBeNull()
  })

  it('a change focused elsewhere (a ghost, the mini timeline) opens the tab and scrolls its row into view', async () => {
    useAgentActivity.setState({ tab: 'activity' })
    const scrolled: string[] = []
    // jsdom lays nothing out and has no scrollIntoView; record who asked.
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { scrolled.push(this.dataset.changeId ?? '') }
    try {
      render(<AgentPanel editor />)
      await flush()
      act(() => selectChange('Layer:late'))
      await flush()
      expect(screen.getByRole('tab', { name: /Changes/ }).getAttribute('aria-selected')).toBe('true')
      expect(scrolled).toContain('Layer:late')
      // Its row was among the changes that play the same, hidden: focused, they show.
      expect(stillToggle()!.getAttribute('aria-expanded')).toBe('true')
    } finally { delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView }
  })

  describe('a changed range as a row', () => {
    const pair: ChangedRange = { composition_id: ROOT_ID, class: 'modified', t_start_us: S, t_end_us: 3 * S, before_start_us: S, before_end_us: 3 * S,
      source: 'review', change_ids: ['Layer:late', 'Layer:early'] }
    const next: ChangedRange = { composition_id: ROOT_ID, class: 'modified', t_start_us: 8 * S, t_end_us: 9 * S, before_start_us: 8 * S, before_end_us: 9 * S,
      source: 'review', change_ids: ['Layer:late'] }
    const serve = (ranges: ChangedRange[], marked?: ReviewView) => mocks.invoke.mockImplementation(async (channel: string) =>
      channel === 'review_view' ? served({ ...view(1), ranges })
        : channel === 'review_mark_seen' ? { applied: true, view: served(marked!) } : { available: true, url: '', connections: [] })
    const spots = () => [...document.querySelectorAll<HTMLElement>('.agent-range-spot')]
    const toggle = (i: number) => spots()[i]!.querySelector<HTMLButtonElement>('.agent-range-spot-toggle')!
    const expand = (i: number) => spots()[i]!.querySelector<HTMLButtonElement>('.agent-range-spot-expand')!
    const inRange = () => rows().filter(r => r.dataset.inRange).map(r => r.dataset.changeId)

    it('focuses on click without expanding details; the chevron expands its causes', async () => {
      serve([pair, next])
      const scrolled: string[] = []
      HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { scrolled.push(this.dataset.changeId ?? (this.classList.contains('agent-range-spot') ? 'spot' : '')) }
      try {
        render(<AgentPanel editor />)
        await flush()
        expect(spots()).toHaveLength(2)
        // Closed: headline on row 1, timecode + names and expand count pill on row 2.
        expect(expand(0).getAttribute('aria-expanded')).toBe('false')
        expect(toggle(0).textContent).toBe('Content changed · 2.0 s')
        expect(spots()[0]!.querySelector('.agent-range-spot-summary')!.textContent).toBe('00:00:01:00 · Early clip, Late clip')
        expect(expand(0).textContent).toBe('2 changes')
        expect(inRange()).toEqual([])
        // Top-row actions: tack and confirm; expand pill sits on the sub-row.
        const top = spots()[0]!.querySelector<HTMLElement>('.agent-range-spot-top')!
        expect([...top.querySelectorAll('button:not(.agent-work-heading)')].map(b => b.getAttribute('aria-label')))
          .toEqual(['Add a tack', 'Mark as confirmed'])
        // Clicking the card focuses the range without expanding its detail rows.
        fireEvent.click(toggle(0))
        expect(useReviewFocus.getState().focus).toMatchObject({ kind: 'range', step: null })
        expect(spots()[0]!.dataset.selected).toBe('true')
        expect(scrolled.at(-1)).toBe('spot')
        expect(expand(0).getAttribute('aria-expanded')).toBe('false')
        expect(inRange()).toEqual([])
        // Clicking the chevron expands its causes on demand.
        fireEvent.click(expand(0))
        expect(expand(0).getAttribute('aria-expanded')).toBe('true')
        expect(inRange()).toEqual(['Layer:early', 'Layer:late'])
        // Play and the neighbours are the bar's alone, above the list.
        expect(within(spots()[0]!).queryByRole('group', { name: 'Changed range' })).toBeNull()
        // A row's press steps to it, keeping the range; Esc steps back, then lets go.
        const late = rows().find(r => r.dataset.changeId === 'Layer:late')!
        const button = within(late).getByRole('button', { name: /Late clip/ })
        fireEvent.click(button)
        expect(useReviewFocus.getState().focus).toMatchObject({ kind: 'range', step: 'Layer:late' })
        expect(late.dataset.selected).toBe('true')
        fireEvent.keyDown(button, { key: 'Escape' })
        expect(useReviewFocus.getState().focus).toMatchObject({ kind: 'range', step: null })
        fireEvent.keyDown(button, { key: 'Escape' })
        expect(useReviewFocus.getState().focus).toBeNull()
        // Esc releases focus without collapsing explicitly expanded details.
        expect(inRange()).toEqual(['Layer:early', 'Layer:late'])
        fireEvent.click(expand(0))
        expect(inRange()).toEqual([])
      } finally { delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView }
    })

    it('closes on its pill while a change inside it holds the focus, keeping the range focused', async () => {
      serve([pair, next])
      render(<AgentPanel editor />)
      await flush()
      // A change focused from the timeline opens the range it causes.
      act(() => selectChange('Layer:early'))
      await flush()
      expect(expand(0).getAttribute('aria-expanded')).toBe('true')
      fireEvent.click(expand(0))
      expect(expand(0).getAttribute('aria-expanded')).toBe('false')
      expect(inRange()).toEqual([])
      expect(useReviewFocus.getState().focus).toMatchObject({ kind: 'range', id: rangeKey(pair), step: null })
    })

    it('names the other ranges a change makes differ, and goes to one', async () => {
      serve([pair, next])
      render(<AgentPanel editor />)
      await flush()
      fireEvent.click(expand(0))
      const late = rows().find(r => r.dataset.changeId === 'Layer:late')!
      // A line of its own inside the row, named by where that range starts.
      const also = within(late).getByRole('group', { name: 'This change also affects' })
      expect(also.closest('.agent-tack-row')).not.toBeNull()
      const to = within(also).getByRole('button', { name: 'This change also affects 00:00:08:00. Click to go there' })
      // Its face is where it goes; what it means is its tooltip's.
      expect(to.textContent).toBe('00:00:08:00')
      fireEvent.click(to)
      expect(useReviewFocus.getState()).toMatchObject({ focus: { kind: 'range', step: 'Layer:late' }, range: { t_start_us: 8 * S } })
      expect(expand(1).getAttribute('aria-expanded')).toBe('true')
    })

    it('marks a range confirmed from its head, a different icon each way, and the stat takes it off', async () => {
      serve([pair, next], { ...view(1), content_revision: 2, ranges: [{ ...pair, seen: true }, next] })
      render(<AgentPanel editor />)
      await flush()
      const stat = () => [...document.querySelectorAll('.agent-changes-stat [aria-hidden="true"]')].map(e => e.textContent)
      expect(stat()).toEqual(['+0', '−0', '~2'])
      const check = spots()[0]!.querySelector<HTMLButtonElement>('.agent-range-spot-seen')!
      const icon = () => spots()[0]!.querySelector('.agent-range-spot-seen svg')!.getAttribute('class')
      expect(check.getAttribute('aria-pressed')).toBe('false')
      const unconfirmed = icon()
      fireEvent.click(check)
      await flush()
      expect(calls('review_mark_seen')).toEqual([{ composition_id: ROOT_ID, t_start_us: S, t_end_us: 3 * S, seen: true }])
      expect(spots()[0]!.querySelector('.agent-range-spot-seen')!.getAttribute('aria-pressed')).toBe('true')
      // A shape of its own, not a shade of the same one.
      expect(icon()).not.toBe(unconfirmed)
      expect(stat()).toEqual(['+0', '−0', '~1'])
      expect(document.querySelector('.agent-range-bar')!.textContent).not.toMatch(/confirmed/)
    })

    it('heads the list with the ranges left to confirm, by class; all confirmed, it says so and Approve all leads', async () => {
      const removed: ChangedRange = { ...next, class: 'removed' }
      serve([pair, removed])
      render(<AgentPanel editor />)
      await flush()
      const figures = async () => {
        const out: string[][] = []
        for (const s of document.querySelectorAll<HTMLElement>('.agent-changes-stats .agent-changes-stat'))
          out.push([s.querySelector('[aria-hidden="true"]')!.textContent!, await tooltipOf(s)])
        return out
      }
      expect(await figures()).toEqual([['+0', 'Added'], ['−1', 'Removed'], ['~1', 'Modified']])
      expect(document.querySelector('.agent-changes-stats')!.firstElementChild!.classList.contains('sr-only')).toBe(true)
      expect(screen.getByRole('button', { name: 'Approve all' }).classList.contains('is-ready')).toBe(false)
    })

    it('says so once every range is confirmed, and Approve all leads', async () => {
      serve([{ ...pair, seen: true }, { ...next, seen: true }])
      render(<AgentPanel editor />)
      await flush()
      expect(document.querySelector('.agent-changes-stats')!.textContent).toBe('All 2 confirmed')
      expect(screen.getByRole('button', { name: 'Approve all' }).classList.contains('is-ready')).toBe(true)
      // The tab's tick reads as the same count, not as one range.
      expect(document.querySelector('.agent-panel-tab-count.tab-changes.is-ready')!.getAttribute('aria-label')).toBe('All 2 confirmed')
    })

    it('keeps Approve all secondary while another timeline still has unconfirmed ranges, and offers a jump card', async () => {
      const inGroup: ChangedRange = { composition_id: 'grp', class: 'modified', t_start_us: 0, t_end_us: S, before_start_us: 0, before_end_us: S, source: 'review', change_ids: ['Layer:inner'] }
      serve([{ ...pair, seen: true }, inGroup])
      render(<AgentPanel editor />)
      await flush()
      expect(document.querySelector('.agent-changes-stats')!.textContent).toBe('Confirmed here · 1 left elsewhere')
      expect(screen.getByRole('button', { name: 'Approve all' }).classList.contains('is-ready')).toBe(false)
      const jump = document.querySelector<HTMLButtonElement>('.agent-range-other-timeline-btn')!
      expect(jump.textContent).toContain('Intro')
      expect(jump.textContent).toContain('1 range to confirm')
      expect(jump.textContent).toContain('Open Group')
      fireEvent.click(jump)
      expect(useCompositionAnchorStore.getState().focusedId).toBe('grp')
      // Inside the Group, the jump back to the root composition says Open film.
      const back = document.querySelector<HTMLButtonElement>('.agent-range-other-timeline-btn')!
      expect(back.textContent).toContain('Open film')
    })

    it('does not double-count or demand a Group jump when the root film already covers that Group range', async () => {
      const rootWithGroup: ChangedRange = { ...pair, change_ids: ['Layer:late', 'Layer:inner'] }
      const coveredGroup: ChangedRange = { composition_id: 'grp', class: 'modified', t_start_us: 0, t_end_us: S, before_start_us: 0, before_end_us: S, source: 'review', change_ids: ['Layer:inner'] }
      serve([rootWithGroup, coveredGroup])
      const { unmount } = render(<AgentPanel editor />)
      await flush()
      // Tab badge counts only the root range (1), not root + covered Group (2).
      expect(document.querySelector('.agent-panel-tab-count.tab-changes')!.textContent).toBe('1')
      expect(document.querySelector('.agent-range-other-timeline-btn')).toBeNull()
      unmount()
      resetReviewForTests()

      // Confirming the root range alone makes Approve all ready even though the covered Group copy stays unseen.
      serve([{ ...rootWithGroup, seen: true }, coveredGroup])
      render(<AgentPanel editor />)
      await flush()
      expect(document.querySelector('.agent-changes-stats')!.textContent).toBe('The range is confirmed')
      expect(screen.getByRole('button', { name: 'Approve all' }).classList.contains('is-ready')).toBe(true)
      expect(document.querySelector('.agent-panel-tab-count.tab-changes.is-ready')).toBeTruthy()
    })

    it('in a Group, lists a range the film covers as confirmed with the film, and counts only its own', async () => {
      const rootWithGroup: ChangedRange = { ...pair, change_ids: ['Layer:late', 'Layer:inner'] }
      const coveredGroup: ChangedRange = { composition_id: 'grp', class: 'modified', t_start_us: 0, t_end_us: S, before_start_us: 0, before_end_us: S, source: 'review', change_ids: ['Layer:inner'] }
      const ownGroup: ChangedRange = { composition_id: 'grp', class: 'added', t_start_us: 2 * S, t_end_us: 3 * S, before_start_us: 2 * S, before_end_us: 2 * S, source: 'review', change_ids: ['Layer:only-here'] }
      serve([{ ...rootWithGroup, seen: true }, coveredGroup, ownGroup])
      render(<AgentPanel editor />)
      await flush()
      act(() => { openComposition('grp', null) })
      await flush()
      expect(spots()).toHaveLength(2)
      const covered = spots()[0]!
      expect(covered.querySelector('.agent-range-spot-summary')!.textContent).toContain('Confirmed with the film')
      expect(covered.querySelector('.agent-range-spot-seen')).toBeNull()
      expect(covered.dataset.seen).toBe('true')
      expect(spots()[1]!.querySelector('.agent-range-spot-seen')).not.toBeNull()
      // The stat counts the Group's own range alone; Approve all waits for it.
      expect([...document.querySelectorAll('.agent-changes-stats .agent-changes-stat [aria-hidden="true"]')].map(e => e.textContent)).toEqual(['+1', '−0', '~0'])
      expect(screen.getByRole('button', { name: 'Approve all' }).classList.contains('is-ready')).toBe(false)
    })

    it('in the agent view, offers the way to a Group with ranges to confirm through the editor', async () => {
      const inGroup: ChangedRange = { composition_id: 'grp', class: 'modified', t_start_us: 0, t_end_us: S, before_start_us: 0, before_end_us: S, source: 'review', change_ids: ['Layer:inner'] }
      serve([{ ...pair, seen: true }, inGroup])
      useAgentActivity.setState({ mode: 'agent' })
      render(<AgentPanel />)
      await flush()
      const jump = document.querySelector<HTMLButtonElement>('.agent-range-other-timeline-btn')!
      expect(jump.textContent).toContain('1 range to confirm')
      expect(jump.textContent).toContain('Open in the editor')
      fireEvent.click(jump)
      expect(useAgentActivity.getState().mode).toBe('editor')
      expect(useCompositionAnchorStore.getState().focusedId).toBe('grp')
    })

    it('offers a Hide confirmed toggle once at least one range is confirmed, and recovers when all are hidden', async () => {
      // With no confirmed ranges yet, the filter toggle stays out of the way.
      serve([pair, next])
      const { unmount } = render(<AgentPanel editor />)
      await flush()
      expect(screen.queryByRole('button', { name: 'Hide confirmed' })).toBeNull()
      unmount()
      resetReviewForTests()

      // With one confirmed and one unconfirmed, toggling hides confirmed cards
      // and releases focus if the focused card was confirmed.
      serve([{ ...pair, seen: true }, next])
      const second = render(<AgentPanel editor />)
      await flush()
      fireEvent.click(toggle(0))
      expect(useReviewFocus.getState().range).toMatchObject({ t_start_us: S })
      fireEvent.click(screen.getByRole('button', { name: 'Hide confirmed' }))
      expect(spots()).toHaveLength(1)
      expect(useReviewFocus.getState().focus).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Show confirmed' }))
      expect(spots()).toHaveLength(2)
      second.unmount()
      resetReviewForTests()

      // When every range here is confirmed and hidden, a quiet note lets the user bring them back.
      serve([{ ...pair, seen: true }])
      render(<AgentPanel editor />)
      await flush()
      fireEvent.click(screen.getByRole('button', { name: 'Hide confirmed' }))
      expect(spots()).toHaveLength(0)
      expect(screen.getByText('All ranges here are confirmed')).toBeTruthy()
      fireEvent.click(document.querySelector<HTMLButtonElement>('.agent-changes-filtered-empty .agent-changes-still-toggle')!)
      expect(spots()).toHaveLength(1)
    })

    it('syncs the range bar to the focused range and advances to the next unconfirmed on confirm', async () => {
      serve([pair, next], { ...view(1), content_revision: 2, ranges: [{ ...pair, seen: true }, next] })
      render(<AgentPanel editor />)
      await flush()
      setPlayheadTimeUs(0)
      // Focus the second range while playhead sits at 0: RangeBar reflects
      // the focused range (Play, 2 of 2, prev enabled, next disabled) and the
      // local scrubber opens directly inside the selected range card.
      expect(screen.queryByTestId('range-scrubber')).toBeNull()
      fireEvent.click(toggle(1))
      const bar = screen.getByRole('group', { name: 'Changed range' })
      expect(within(bar).queryByTestId('range-scrubber')).toBeNull()
      expect(within(spots()[1]!).getByTestId('range-scrubber')).toBeTruthy()
      expect(within(bar).getByRole('button', { name: /Play/ })).toBeTruthy()
      expect(within(bar).getByRole('button', { name: '2 of 2' })).toBeTruthy()
      expect(within(bar).getByRole('button', { name: 'Previous range' }).getAttribute('aria-disabled')).toBeNull()
      expect(within(bar).getByRole('button', { name: 'Next range' }).getAttribute('aria-disabled')).toBe('true')
      // Focus the first range and confirm it: focus advances to the second (unconfirmed).
      fireEvent.click(toggle(0))
      expect(useReviewFocus.getState().range).toMatchObject({ t_start_us: S })
      fireEvent.click(spots()[0]!.querySelector<HTMLButtonElement>('.agent-range-spot-seen')!)
      await flush()
      expect(useReviewFocus.getState().range).toMatchObject({ t_start_us: 8 * S })
    })

    it('lists a Motif source change inside the range it affects with a Source badge, not in a separate section', async () => {
      const motifChange = change({ id: 'Motif:sticker', class: 'modified', composition_id: null, details: [{ type: 'aspect', aspect: 'content' }] })
      const withMotif: ChangedRange = { ...pair, change_ids: ['Layer:late', 'Motif:sticker'] }
      mocks.invoke.mockImplementation(async (channel: string) =>
        channel === 'review_view' ? served({ ...view(1, [...unreviewed, motifChange]), ranges: [withMotif] }) : { available: true, url: '', connections: [] })
      render(<AgentPanel editor />)
      await flush()
      expect(screen.queryByText('Across ranges')).toBeNull()
      fireEvent.click(expand(0))
      const motifRow = rows().find(r => r.dataset.changeId === 'Motif:sticker')!
      expect(motifRow).toBeTruthy()
      expect(within(motifRow).getByText('Source')).toBeTruthy()
    })

    it('heads a range in playback words, its class hue on them, while its rows keep their own class', async () => {
      // Less film, made by trimming a clip: a removed range of a modified change.
      serve([{ ...pair, class: 'removed', t_end_us: S, before_end_us: 2 * S, change_ids: ['Layer:late'] }])
      render(<AgentPanel editor />)
      await flush()
      expect(spots()[0]!.classList.contains('class-removed')).toBe(true)
      expect(toggle(0).querySelector('.agent-range-spot-head')!.textContent).toBe('Cut 1.0 s')
      fireEvent.click(expand(0))
      const late = rows().find(r => r.dataset.changeId === 'Layer:late')!
      expect(within(late).getByText('Modified')).toBeTruthy()
    })

    it('names every change in its closed sub-row beside the count pill; open, keeps the timecode and count pill', async () => {
      serve([{ ...pair, change_ids: ['Layer:late', 'Layer:early', 'Layer:a'] }])
      render(<AgentPanel editor />)
      await flush()
      const summary = () => spots()[0]!.querySelector('.agent-range-spot-summary')!
      const names = summary().textContent!
      expect(names.split(' · ')[1]!.split(', ')).toHaveLength(3)
      expect(expand(0).textContent).toBe('3 changes')
      fireEvent.click(expand(0))
      expect(summary().textContent).toBe('00:00:01:00')
      expect(expand(0).textContent).toBe('3 changes')
    })

    it('shows the open tacks over a range, and opens a tack from it that keeps its span', async () => {
      serve([pair, next])
      const tack = (id: string, t: number, status = 'open') => ({ id, label: `Tack ${id}`, status, composition_id: ROOT_ID, t_us: t, end_t_us: t + S })
      act(() => useAgentActivity.setState({ snapshot: {
        workspace_id: 'w', revision: 1, session: null, sessions: [], activities: [], evicted: 0, lock_reason: null, checkpoints: [],
        tacks: [tack('in', 2 * S), tack('closed', 2 * S, 'resolved'), tack('away', 5 * S)],
      } as unknown as AgentActivitySnapshot }))
      render(<AgentPanel editor />)
      await flush()
      const tacks = spots()[0]!.querySelector<HTMLButtonElement>('.agent-range-spot-tacks')!
      expect([tacks.textContent, tacks.getAttribute('aria-label')]).toEqual(['1', '1 open tack here'])
      expect(spots()[1]!.querySelector('.agent-range-spot-tacks')).toBeNull()
      fireEvent.click(within(spots()[0]!).getByRole('button', { name: 'Add a tack' }))
      expect(useTackComposeStore.getState()).toMatchObject({
        place: { compositionId: ROOT_ID, tUs: S, endTUs: 3 * S }, fromRange: { t_start_us: S, t_end_us: 3 * S } })
      act(() => closeTackCompose())
    })
  })

  describe('the range bar with no range focused', () => {
    const at = (s: number, e: number, composition_id = ROOT_ID): ChangedRange => ({ composition_id, class: 'modified', t_start_us: s, t_end_us: e,
      before_start_us: s, before_end_us: e, source: 'review', change_ids: ['Layer:late'] })
    const serve = (ranges: ChangedRange[]) => mocks.invoke.mockImplementation(async (channel: string) =>
      channel === 'review_view' ? served({ ...view(1), ranges }) : { available: true, url: '', connections: [] })
    const bar = () => screen.queryByRole('group', { name: 'Changed range' })

    it('tells how many ranges there are and how long they run, apart from the entity stat', async () => {
      // A cut point counts and adds no time.
      serve([at(S, 3 * S), at(5 * S, 5 * S)])
      render(<AgentPanel editor />)
      await flush()
      expect(bar()!.textContent).toContain('2 spots, 2.0 s in all')
      expect(document.querySelector('.agent-changes-stats')!.textContent).not.toContain('spot')
      // The arrows are named in the bar's words, each with its key.
      const [prev, next] = [...bar()!.querySelectorAll('.agent-range-bar-spots button')]
      expect(await tooltipOf(prev!.parentElement!)).toMatch(/^Previous range.*Alt/)
      expect(await tooltipOf(next!.parentElement!)).toMatch(/^Next range.*Alt/)
    })

    it('with nothing but cut points, has no length to tell', async () => {
      serve([at(5 * S, 5 * S)])
      render(<AgentPanel editor />)
      await flush()
      expect(bar()!.textContent).toContain('1 cut point')
    })

    it('Review focuses the range under or after the playhead — past the last, the first', async () => {
      serve([at(S, 3 * S), at(5 * S, 6 * S)])
      render(<AgentPanel editor />)
      await flush()
      setPlayheadTimeUs(4 * S)
      fireEvent.click(within(bar()!).getByRole('button', { name: /Review/ }))
      expect(useReviewFocus.getState().range).toMatchObject({ t_start_us: 5 * S })
      act(() => useReviewFocus.setState({ focus: null, range: null }))
      setPlayheadTimeUs(7 * S)
      fireEvent.click(within(bar()!).getByRole('button', { name: /Review/ }))
      expect(useReviewFocus.getState().range).toMatchObject({ t_start_us: S })
    })

    it('in a Group\'s timeline names the Group\'s own, and offers the film\'s', async () => {
      serve([at(S, 3 * S), at(5 * S, 6 * S)])
      render(<AgentPanel editor />)
      await flush()
      act(() => { openComposition('grp', null) })
      expect(bar()!.textContent).toContain('No changed ranges in this Group')
      fireEvent.click(within(bar()!).getByRole('button', { name: /Film: 2/ }))
      expect(useCompositionAnchorStore.getState().focusedId).toBe(ROOT_ID)
      expect(bar()!.textContent).toContain('2 spots')
    })
  })
})
