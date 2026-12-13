// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChangedRange, EntityKey, ReviewView } from '../../shared/review'
import { registerTransport, releaseTransport, setTransportSnapshot, type TransportHandle } from '../state/playbackStore'
import { playheadTimeUs, setPlayheadTimeUs } from '../state/playheadStore'
import { useProjectStore } from '../state/projectStore'
import { setRangeIn, setRangeOut, useRangeStore } from '../state/rangeStore'
import { ROOT_ID, summaryFixture } from '../testing/summaryFixture'
import { useAgentActivity } from './activityStore'
import { rangeKey, releaseFocus, selectRange, useReviewFocus } from './reviewFocus'
import { resetReviewForTests, useReview } from './reviewStore'
import {
  PLAY_CUT_SIDE_US, PLAY_LEAD_IN_US, PLAY_TAIL_US, hasFocusedReviewRange, nextRange, nextUnconfirmedRange, playChangedRange, rangeAtOrAfter, rangePlaySpan, toggleConfirmChangedRange, walkChangedRange,
} from './rangeWalk'

const markSeen = vi.hoisted(() => vi.fn())
vi.mock('../ipc', async (actual) => ({ ...(await actual<typeof import('../ipc')>()), reviewMarkSeen: markSeen }))

const S = 1_000_000
const R = (start: number, end: number, ids: EntityKey[] = ['Layer:x']): ChangedRange => ({
  composition_id: ROOT_ID, class: end > start ? 'modified' : 'removed', t_start_us: start, t_end_us: end,
  before_start_us: start, before_end_us: end > start ? end : start + S, source: 'review', change_ids: ids,
})
// A stretch, a cut point, a stretch — in time order.
const a = R(2 * S, 3 * S, ['Layer:a'])
const cut = R(5 * S, 5 * S, ['Layer:c'])
const b = R(7 * S, 8 * S, ['Layer:b'])
const ranges = [a, cut, b]

describe('nextRange', () => {
  it('steps to the neighbour of a range in the list, and stops at either end', () => {
    expect(nextRange(ranges, { range: a }, 1)).toBe(cut)
    expect(nextRange(ranges, { range: cut }, -1)).toBe(a)
    expect(nextRange(ranges, { range: b }, 1)).toBeNull()
    expect(nextRange(ranges, { range: a }, -1)).toBeNull()
  })

  it('from the playhead, a range starting in the frame on screen is behind in both directions', () => {
    const frameOf = (us: number) => Math.floor(us / S) * S
    expect(nextRange(ranges, { playheadUs: 2 * S + 10 }, 1, frameOf)).toBe(cut)
    expect(nextRange(ranges, { playheadUs: 2 * S + 10 }, -1, frameOf)).toBeNull()
    expect(nextRange(ranges, { playheadUs: 6 * S }, -1, frameOf)).toBe(cut)
  })
})

describe('what a play runs', () => {
  it('a lead-in before the range and a tail after it, never before the film starts', () => {
    expect(rangePlaySpan(a)).toEqual({ fromUs: a.t_start_us - PLAY_LEAD_IN_US, stopUs: a.t_end_us + PLAY_TAIL_US })
    expect(rangePlaySpan(R(0, S)).fromUs).toBe(0)
  })

  it('a cut point, the same stretch either side of the cut', () => {
    expect(rangePlaySpan(cut)).toEqual({ fromUs: cut.t_start_us - PLAY_CUT_SIDE_US, stopUs: cut.t_start_us + PLAY_CUT_SIDE_US })
  })

  it('without a focus, the range under the playhead or the first after it', () => {
    expect(rangeAtOrAfter(ranges, 2.5 * S)).toBe(a)
    expect(rangeAtOrAfter(ranges, 3 * S)).toBe(cut)
    expect(rangeAtOrAfter(ranges, 5 * S)).toBe(cut)
    expect(rangeAtOrAfter(ranges, 9 * S)).toBeNull()
  })
})

describe('walking and playing on the open timeline', () => {
  const log: string[] = []
  const transport: TransportHandle = {
    play: (untilUs?: number) => { log.push(`play:${untilUs ?? 'end'}`) },
    pause: () => { log.push('pause') },
    seek: (tUs: number) => { log.push(`seek:${tUs}`) },
    isPlaying: () => false,
  }
  const view: ReviewView = {
    version: { session: 1, revision: 1, baseline_revision: 1 }, content_revision: 1, has_baseline: true,
    unreviewed: [], user: [], user_count: 0, decorations: [], ranges: [b, a, cut],
  }
  const focused = () => useReviewFocus.getState().focus
  beforeEach(() => {
    log.length = 0
    resetReviewForTests()
    useProjectStore.getState().apply(summaryFixture({ root: { duration_us: 10 * S } }))
    useAgentActivity.setState({ snapshot: null, tab: 'changes', expanded: {} })
    useReviewFocus.setState({ focus: null, hover: null, range: null })
    useReview.getState().apply(view)
    registerTransport(transport)
    setPlayheadTimeUs(0)
  })
  afterEach(() => { releaseTransport(transport); resetReviewForTests(); vi.restoreAllMocks() })

  it('walks the ranges in time order, parking on each and focusing it, and stops at the end', () => {
    const walk = (dir: 1 | -1) => { walkChangedRange(dir); return [playheadTimeUs(), focused()?.id] }
    expect(walk(1)).toEqual([a.t_start_us, rangeKey(a)])
    expect(walk(1)).toEqual([cut.t_start_us, rangeKey(cut)])
    expect(walk(1)).toEqual([b.t_start_us, rangeKey(b)])
    log.length = 0
    expect(walk(1)).toEqual([b.t_start_us, rangeKey(b)])
    expect(log).toEqual([])
    expect(walk(-1)).toEqual([cut.t_start_us, rangeKey(cut)])
  })

  it('says where it landed for the status line, and that there is nothing further at an end', () => {
    expect(walkChangedRange(1)).toMatchObject({ i18n_key: 'log.changed_range_at', i18n_args: { index: 1, count: 3 } })
    walkChangedRange(1)
    expect(walkChangedRange(1)).toMatchObject({ i18n_args: { index: 3, count: 3 } })
    expect(walkChangedRange(1)).toMatchObject({ i18n_key: 'log.changed_range_last' })
    selectRange(a)
    expect(walkChangedRange(-1)).toMatchObject({ i18n_key: 'log.changed_range_first' })
  })

  it('walks from the playhead when nothing is focused', () => {
    releaseFocus()
    setPlayheadTimeUs(6 * S)
    walkChangedRange(-1)
    expect([playheadTimeUs(), focused()?.id]).toEqual([cut.t_start_us, rangeKey(cut)])
  })

  it('plays the focused range and bounds the play on the transport, leaving in and out alone', () => {
    setRangeIn(S)
    setRangeOut(9 * S)
    selectRange(a)
    playChangedRange()
    const span = rangePlaySpan(a)
    expect(log).toEqual([`seek:${span.fromUs}`, `play:${span.stopUs}`])
    expect(useRangeStore.getState()).toMatchObject({ inUs: S, outUs: 9 * S })
  })

  it('a play through to its bound confirms nothing: one watch is seldom enough to judge a range', async () => {
    markSeen.mockReset()
    selectRange(a)
    playChangedRange()
    setTransportSnapshot({ phase: 'playing', requestedPlaying: true, error: null })
    setPlayheadTimeUs(rangePlaySpan(a).stopUs - 33_333)
    setTransportSnapshot({ phase: 'paused', requestedPlaying: false, error: null })
    await Promise.resolve()
    expect(markSeen).not.toHaveBeenCalled()
  })

  it('the confirm key marks the focused Review range and moves on to the next unconfirmed one; it needs a focus', async () => {
    markSeen.mockReset()
    markSeen.mockImplementation(async ({ seen }: { seen: boolean }) => ({
      applied: true, view: { ...view, content_revision: 2, ranges: [b, seen ? { ...a, seen: true as const } : a, cut] },
    }))
    toggleConfirmChangedRange()
    expect(markSeen).not.toHaveBeenCalled()
    selectRange(a)
    toggleConfirmChangedRange()
    await vi.waitFor(() => expect(markSeen).toHaveBeenLastCalledWith(expect.objectContaining({ t_start_us: a.t_start_us, t_end_us: a.t_end_us, seen: true })))
    await vi.waitFor(() => expect(useReview.getState().view?.ranges.find(r => rangeKey(r) === rangeKey(a))?.seen).toBe(true))
    // Confirmed, the focus walks on in time order: the cut after it.
    await vi.waitFor(() => expect(useReviewFocus.getState().focus).toMatchObject({ kind: 'range', id: rangeKey(cut) }))
  })

  it('the confirm key on a confirmed range takes the mark back and keeps the focus there', async () => {
    markSeen.mockReset()
    markSeen.mockImplementation(async ({ seen }: { seen: boolean }) => ({
      applied: true, view: { ...view, content_revision: 3, ranges: [b, seen ? { ...a, seen: true as const } : a, cut] },
    }))
    useReview.getState().apply({ ...view, content_revision: 2, ranges: [b, { ...a, seen: true as const }, cut] })
    selectRange({ ...a, seen: true })
    toggleConfirmChangedRange()
    await vi.waitFor(() => expect(markSeen).toHaveBeenLastCalledWith(expect.objectContaining({ seen: false })))
    await vi.waitFor(() => expect(useReview.getState().view?.ranges.find(r => rangeKey(r) === rangeKey(a))?.seen).toBeUndefined())
    expect(useReviewFocus.getState().focus).toMatchObject({ kind: 'range', id: rangeKey(a) })
  })

  it('the confirm key leaves a Group range the film covers: it is confirmed in the film', async () => {
    markSeen.mockReset()
    const inGroup: ChangedRange = { ...a, composition_id: 'grp' }
    useReview.getState().apply({ ...view, content_revision: 4, ranges: [a, cut, b, inGroup] })
    selectRange(inGroup)
    expect(hasFocusedReviewRange()).toBe(false)
    toggleConfirmChangedRange()
    await Promise.resolve()
    expect(markSeen).not.toHaveBeenCalled()
    selectRange(a)
    expect(hasFocusedReviewRange()).toBe(true)
  })

  it('the next unconfirmed range is the next in time, wrapping past the last, or none', () => {
    const seen = { seen: true as const }
    expect(nextUnconfirmedRange([b, a, cut], a)).toBe(cut)
    expect(nextUnconfirmedRange([b, a, { ...cut, ...seen }], a)).toBe(b)
    expect(nextUnconfirmedRange([b, a, cut], b)).toBe(a)
    expect(nextUnconfirmedRange([{ ...b, ...seen }, a, { ...cut, ...seen }], a)).toBeNull()
  })

  it('without a focus, plays the range under or after the playhead', () => {
    setPlayheadTimeUs(4 * S)
    playChangedRange()
    const span = rangePlaySpan(cut)
    expect(log).toEqual([`seek:${span.fromUs}`, `play:${span.stopUs}`])
  })
})
