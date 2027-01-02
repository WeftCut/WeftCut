// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import i18n from '../i18n'
import type { AgentActivity, AgentActivitySnapshot, TackView } from '../../shared/agent-activity'
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), jump: vi.fn(), reveal: vi.fn(() => true), seekLocal: vi.fn(),
  listeners: new Map<string, (e: { payload: unknown }) => void>() }))
vi.mock('@/bridge/ipc', () => ({ invoke: mocks.invoke }))
vi.mock('@/bridge/events', () => ({
  listen: vi.fn(async (name: string, fn: (e: { payload: unknown }) => void) => {
    mocks.listeners.set(name, fn)
    return () => { if (mocks.listeners.get(name) === fn) mocks.listeners.delete(name) }
  }),
}))
vi.mock('../state/navigation', async (importActual) => ({
  ...await importActual<typeof import('../state/navigation')>(), jumpFocusedLocalUs: mocks.jump, revealLayerWithoutSeek: mocks.reveal,
}))
vi.mock('../state/playheadProjection', async (importActual) => ({
  ...await importActual<typeof import('../state/playheadProjection')>(), seekLocalUs: mocks.seekLocal,
}))
vi.mock('../settings/AgentSection', () => ({ AgentSection: () => <div>Connection configuration</div> }))
import { AgentPanel } from './AgentPanel'
import { useAgentActivity } from './activityStore'
import { useAgentConnectionsStore } from './connectionsStore'
import { AGENT_CONNECTIONS_CHANNEL, AGENT_CONNECTIONS_EVENT } from '../../shared/agent-activity'
import { resetReviewForTests, useReview } from './reviewStore'
import { useProjectStore } from '../state/projectStore'
import { ROOT_ID, summaryFixture } from '../testing/summaryFixture'
import type { LayerSummary } from '../ipc'
import { selectTack, useReviewFocus } from './reviewFocus'

function activity(patch: Partial<AgentActivity> = {}): AgentActivity {
  return { id: 'a', session_id: null, connection_id: 'c', client: 'Test client', tool: 'analyze_clips', kind: 'read',
    started_at: '2026-09-10T00:00:00Z', ended_at: '2026-09-10T00:00:01Z', state: 'done', duration_ms: 1000,
    message: 'Analyze clip', affected: [{ kind: 'Layer', id: 'gone' }], entity_labels: [{ text: 'Interview A' }],
    history_ids: [], effect: null, args: { layer_id: 'gone' }, error: null, ...patch }
}
function seed(activities: AgentActivity[], patch: Partial<AgentActivitySnapshot> = {}) {
  useAgentActivity.getState().receive({ workspace_id: 'project', revision: 1, session: null, sessions: [], activities, evicted: 0, lock_reason: null, checkpoints: [], tacks: [], ...patch })
}
beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  mocks.invoke.mockReset().mockResolvedValue({ available: true, url: 'http://127.0.0.1:1234/mcp', connections: [] })
  mocks.jump.mockReset(); mocks.reveal.mockReset().mockReturnValue(true); mocks.seekLocal.mockReset()
  useAgentConnectionsStore.setState({ snapshot: null })
  useAgentActivity.setState({ snapshot: null, ready: false, mode: 'editor', seenSession: null, expanded: {}, tackDrafts: {}, filter: 'all', anchor: null, following: true, tab: 'activity' })
 
useReviewFocus.setState({ focus: null, hover: null })
})
afterEach(() => { cleanup(); resetReviewForTests() })

describe('AgentPanel', () => {
  it('shows readable objects, failures, and connection facts without navigation in agent mode', async () => {
    seed([activity({ state: 'error', error: 'The media file is unavailable' })])
    render(<AgentPanel />)
    expect(screen.getByText('Interview A')).toBeTruthy()
    expect(screen.getByText('The media file is unavailable')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Analyze clip/ }))
    expect(screen.queryByRole('button', { name: /Locate object|Object no longer exists/ })).toBeNull()
    await screen.findByText('MCP service ready')
    fireEvent.click(screen.getByRole('button', { name: 'MCP service ready' }))
    expect(screen.getByText('http://127.0.0.1:1234/mcp')).toBeTruthy()
  })

  it('says which connection hears new tacks, and says nothing of one that does not', async () => {
    const at = '2026-01-01T00:00:00.000Z'
    mocks.invoke.mockResolvedValue({ available: true, url: '', connections: [
      { id: 'a', client: 'listener', version: '1', connected_at: at, last_activity_at: at, listening: true },
      { id: 'b', client: 'silent', version: '1', connected_at: at, last_activity_at: at, listening: false },
    ] })
    render(<AgentPanel />)
    fireEvent.click(await screen.findByRole('button', { name: 'MCP service ready' }))
    const row = (client: string) => screen.getByText(`${client} 1`).parentElement!.textContent
    expect(row('listener')).toContain('hears new tacks')
    expect(row('silent')).not.toContain('hears new tacks')
  })

  it('follows the connections main pushes, and never asks again on a timer', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
    try {
      render(<AgentPanel />)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      fireEvent.click(screen.getByRole('button', { name: 'MCP service ready' }))
      expect(screen.getByText(i18n.t('agent_panel.no_connections'))).toBeTruthy()
      const at = '2026-01-01T00:00:00.000Z'
      act(() => mocks.listeners.get(AGENT_CONNECTIONS_EVENT)!({ payload: { available: true, url: '', connections: [
        { id: 'a', client: 'pushed-client', version: '2', connected_at: at, last_activity_at: at, listening: false },
      ] } }))
      expect(screen.getByText('pushed-client 2')).toBeTruthy()
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(mocks.invoke.mock.calls.filter(([channel]) => channel === AGENT_CONNECTIONS_CHANNEL)).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows a cancelled call as Cancelled, never as a failure', () => {
    seed([activity({ state: 'cancelled', error: null })])
    const { container } = render(<AgentPanel />)
    expect(screen.getByText('Cancelled')).toBeTruthy()
    expect(screen.queryByText('Failed')).toBeNull()
    expect(container.querySelector('.agent-activity.state-cancelled')).toBeTruthy()
    expect(container.querySelector('.agent-activity-error')).toBeNull()
  })

  it('keeps expansion when switching layouts and disables navigation for missing objects', () => {
    seed([activity()])
    const first = render(<AgentPanel />)
    fireEvent.click(screen.getByRole('button', { name: /Analyze clip/ }))
    first.unmount()
    render(<AgentPanel editor />)
    expect(screen.getByRole('button', { name: 'Object no longer exists' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByText('analyze_clips')).toBeTruthy()
  })

  it('never offers a stale or locked checkpoint restore', () => {
    seed([activity({ kind: 'checkpoint', checkpoint_id: 'cp', message: 'Before edit' })], { checkpoints: [{ id: 'cp', label: 'Before edit' }], lock_reason: '' })
    const first = render(<AgentPanel />)
    expect(screen.getByRole('button', { name: 'Restore' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: 'Unlock undo' })).toBeTruthy()
    act(() => useAgentActivity.getState().receive({ ...useAgentActivity.getState().snapshot!, revision: 2, lock_reason: null, checkpoints: [] }))
    expect(screen.getByRole('button', { name: 'Checkpoint unavailable' }).hasAttribute('disabled')).toBe(true)
    first.unmount()
  })

  it('ends locally through IPC while retaining agent view', async () => {
    const session = { id: 'work', connection_id: 'c', client: 'Client', reason: 'Cut interview', started_at: '', ended_at: null, end_reason: null, checkpoint_id: 'cp' }
    seed([activity({ session_id: 'work' })], { session, sessions: [session] })
    render(<AgentPanel />)
    // One status row: the session's reason stands in for the running count.
    const row = document.querySelector<HTMLElement>('.agent-status-row')!
    const live = within(row).getByRole('status')
    expect(live.textContent).toBe('Cut interview')
    expect(live.title).toBe('Client · Cut interview')
    expect(within(row).getByRole('button', { name: 'MCP status unavailable' })).toBeTruthy()
    expect(document.querySelectorAll('.agent-status-row')).toHaveLength(1)
    expect(screen.getAllByRole('status'), 'no second row repeats the session').toEqual([live])
    fireEvent.click(within(row).getByRole('button', { name: 'End work session' }))
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('agent_session_end'))
    act(() => useAgentActivity.getState().receive({ ...useAgentActivity.getState().snapshot!, revision: 2, session: null, sessions: [{ ...session, ended_at: 'now', end_reason: 'user' }] }))
    expect(useAgentActivity.getState().mode).toBe('agent')
    expect(within(row).getByRole('status').textContent).toBe('No operations running')
    expect(within(row).queryByRole('button', { name: 'End work session' })).toBeNull()
  })

  it('outside a work session the status row says what is running', () => {
    seed([activity({ state: 'running', ended_at: null, duration_ms: null }), activity({ id: 'b', state: 'running', ended_at: null, duration_ms: null })])
    render(<AgentPanel />)
    const live = within(document.querySelector<HTMLElement>('.agent-status-row')!).getByRole('status')
    expect(live.textContent).toBe('2 operations running')
    expect(live.title).toBe('')
  })

  it('keeps the lock on one line: reason, its title, Unlock', () => {
    seed([], { lock_reason: 'Rough cut batch' })
    render(<AgentPanel />)
    const lock = document.querySelector<HTMLElement>('.agent-history-lock')!
    expect(within(lock).getByText('Rough cut batch').title).toBe('Rough cut batch')
    expect(within(lock).getByRole('button', { name: 'Unlock undo' })).toBeTruthy()
  })

  it('a running clip-compute row shows its job: waiting with an hourglass, the live phase, Cancel, and a disconnected caller', async () => {
    const { receiveComputeJobs } = await import('../compute/computeJobsStore')
    const since = new Date(Date.now() - 5000).toISOString()
    seed([activity({ tool: 'describe_clip', state: 'running', ended_at: null, duration_ms: null, caller_disconnected: true,
      compute: { job_id: 'job-9', phase: { kind: 'queued', reason: 'memory' }, phase_since: since } })])
    render(<AgentPanel />)
    const row = document.querySelector<HTMLElement>('.agent-activity')!
    expect(row.classList.contains('is-waiting')).toBe(true)
    expect(row.querySelector('.agent-spin')).toBeNull()
    expect(within(row).getByText('Waiting for memory to free up')).toBeTruthy()
    expect(within(row).getByText('Caller disconnected — still running')).toBeTruthy()
    expect(row.querySelector('.agent-activity-status')).toBeNull()
    // The mirror's live job is fresher than the row's copy.
    act(() => receiveComputeJobs({ revision: 1_000_000, jobs: [{ job_id: 'job-9', tool: 'describe_clip', layer_id: 'gone', media_id: 'm',
      window: { t_start_us: 0, t_end_us: 1 }, phase: { kind: 'extracting', done: 4, total: 10 }, phase_since: new Date().toISOString(),
      started_at: since, origin: { kind: 'agent', client: 'Test client' }, callers: 0, caller_disconnected: false, request_ids: [] }] }))
    expect(within(row).getByText('Sampling frames 4/10')).toBeTruthy()
    expect(row.classList.contains('is-waiting')).toBe(false)
    expect(row.querySelector('.agent-spin')).not.toBeNull()
    mocks.invoke.mockImplementation(async (channel: string) => channel === 'compute_job_cancel' ? true : { available: true, url: '', connections: [] })
    fireEvent.click(within(row).getByRole('button', { name: 'Cancel description' }))
    expect(mocks.invoke).toHaveBeenCalledWith('compute_job_cancel', { job_id: 'job-9' })
    act(() => receiveComputeJobs({ revision: 1_000_001, jobs: [] }))
  })

  it('an ended clip-compute row reads as any other', () => {
    seed([activity({ tool: 'transcribe_clip', compute: { job_id: 'job-1', phase: { kind: 'inferring' }, phase_since: '2026-09-10T00:00:00Z' } })])
    render(<AgentPanel />)
    expect(screen.getByText('Completed')).toBeTruthy()
    expect(document.querySelector('.compute-job-status')).toBeNull()
  })

  it('a running non-compute row whose caller went away says so', () => {
    seed([activity({ state: 'running', ended_at: null, duration_ms: null, caller_disconnected: true })])
    render(<AgentPanel />)
    expect(screen.getByText('Caller disconnected — still running')).toBeTruthy()
  })

  it('closes the activity list with the retention note, inside the list', () => {
    seed([activity()])
    render(<AgentPanel />)
    const list = document.querySelector('.agent-activity-list')!
    expect(list.lastElementChild?.textContent).toBe('Recent activity from this project opening. Not restored after reopening.')
    expect(document.querySelector('.agent-activity-panel > footer')).toBeNull()
  })

  it('in the editor the status folds into the tab bar: End beside the tabs, the rest in the service popover', async () => {
    const session = { id: 'work', connection_id: 'c', client: 'Client', reason: 'Cut interview', started_at: '', ended_at: null, end_reason: null, checkpoint_id: 'cp' }
    seed([activity({ session_id: 'work' })], { session, sessions: [session] })
    render(<AgentPanel editor />)
    expect(document.querySelector('.agent-status-row')).toBeNull()
    const head = document.querySelector<HTMLElement>('.agent-panel-head')!
    expect(within(head).getByRole('button', { name: 'End work session' })).toBeTruthy()
    const dot = await within(head).findByRole('button', { name: 'MCP service ready' })
    expect(dot.title).toContain('Cut interview')
    expect(screen.queryByText('http://127.0.0.1:1234/mcp')).toBeNull()
    fireEvent.click(dot)
    const popover = document.querySelector<HTMLElement>('.agent-service-popover')!
    expect(within(popover).getByRole('status').textContent).toBe('Cut interview')
    expect(within(popover).getByText('http://127.0.0.1:1234/mcp')).toBeTruthy()
    fireEvent.click(within(popover).getByRole('button', { name: 'Agent connection settings' }))
    expect(document.querySelector('.agent-service-popover')).toBeNull()
    expect(screen.getByText('Connection configuration')).toBeTruthy()
  })

  it('the editor filters failures from the tab bar, on Activity only, with no filter row', () => {
    seed([activity({ id: 'ok', message: 'Fine call', tool: 'list_media' }), activity({ id: 'bad', state: 'error', error: 'The media file is unavailable' })])
    render(<AgentPanel editor />)
    expect(document.querySelector('.agent-activity-toolbar')).toBeNull()
    const toggle = within(document.querySelector<HTMLElement>('.agent-panel-head')!).getByRole('button', { name: 'Show failures only' })
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(useAgentActivity.getState().filter).toBe('errors')
    fireEvent.click(screen.getByRole('tab', { name: /Tacks/ }))
    expect(screen.queryByRole('button', { name: 'Show failures only' })).toBeNull()
  })

  it('Back to latest floats over the list in both layouts, never in a toolbar row', () => {
    seed([activity()])
    useAgentActivity.setState({ following: false })
    for (const editor of [false, true]) {
      const view = render(<AgentPanel editor={editor} />)
      const latest = screen.getByRole('button', { name: /Back to latest/ })
      expect(latest.closest('.agent-activity-toolbar')).toBeNull()
      expect(latest.parentElement!.classList.contains('agent-activity-body')).toBe(true)
      view.unmount()
    }
    render(<AgentPanel />)
    fireEvent.click(screen.getByRole('button', { name: /Back to latest/ }))
    expect(useAgentActivity.getState().following).toBe(true)
    expect(screen.queryByRole('button', { name: /Back to latest/ })).toBeNull()
  })
})

describe('AgentPanel — per-activity highlight', () => {
  const edit = (patch: Partial<AgentActivity> = {}) => activity({ kind: 'operation', tool: 'add_layers', message: 'Add clips', history_ids: ['op1'], effect: 'applied', ...patch })
  const reply = (available: boolean) => mocks.invoke.mockImplementation(async (channel: string) => channel === 'review_activity_view'
    ? { available, reverted: false, decorations: [], changes: available ? [{ id: 'Layer:x', class: 'added', details: [], composition_id: 'root', ranges: [] }] : [] }
    : { available: true, url: '', connections: [] })

  it('selecting an operation row says the timeline shows its changes, with a way back', async () => {
    reply(true)
    seed([edit()])
    render(<AgentPanel />)
    fireEvent.click(screen.getByRole('button', { name: /Add clips/ }))
    expect(await screen.findByText("Timeline shows this call's changes · 1")).toBeTruthy()
    expect(mocks.invoke).toHaveBeenCalledWith('review_activity_view', { history_ids: ['op1'] })
    fireEvent.click(screen.getByRole('button', { name: 'Back to unreviewed changes' }))
    expect(screen.queryByText(/Timeline shows this call's changes/)).toBeNull()
    // The expanded row offers it again.
    fireEvent.click(screen.getByRole('button', { name: 'Show its changes on the timeline' }))
    expect(await screen.findByText("Timeline shows this call's changes · 1")).toBeTruthy()
    // Another tab clears it.
    fireEvent.click(screen.getByRole('tab', { name: /Changes/ }))
    expect(useReview.getState().activity).toBeNull()
  })

  it('an op that left the history says the detail is no longer available and highlights nothing', async () => {
    reply(false)
    seed([edit()])
    render(<AgentPanel />)
    fireEvent.click(screen.getByRole('button', { name: /Add clips/ }))
    expect(await screen.findByText('Change detail is no longer available: this call has left the undo history.')).toBeTruthy()
    expect(screen.queryByText(/Timeline shows this call's changes/)).toBeNull()
    expect(useReview.getState().activity?.status).toBe('unavailable')
  })

  it('a read row has no changes to show', () => {
    seed([activity()])
    render(<AgentPanel />)
    fireEvent.click(screen.getByRole('button', { name: /Analyze clip/ }))
    expect(screen.queryByRole('button', { name: 'Show its changes on the timeline' })).toBeNull()
    expect(mocks.invoke).not.toHaveBeenCalledWith('review_activity_view', expect.anything())
  })
})

function tack({ awaiting, ...patch }: Partial<TackView> = {}): TackView {
  return { id: 't1', session_id: 'work', connection_id: 'c', client: 'Test client', activity_id: 'a', author: 'agent', seen_at: null, replies: [], kind: 'issue', label: 'Long pause',
    body: 'Keep the breath?', status: 'open', range: { composition_id: 'root', t_us: 2_000_000, end_t_us: 3_000_000 },
    created_at: '', composition_id: 'root', t_us: 2_000_000, end_t_us: 3_000_000,
    outdated: false, follows: null, ...patch, awaiting: awaiting !== undefined ? awaiting : (patch.status ?? 'open') === 'open' ? 'user' : null }
}
const work = { id: 'work', connection_id: 'c', client: 'Client', reason: 'Review pauses', started_at: '', ended_at: null, end_reason: null, checkpoint_id: 'cp' }
const calls = (channel: string) => mocks.invoke.mock.calls.filter(([c]) => c === channel).map(([, args]) => args)
const openTacks = () => fireEvent.click(screen.getByRole('tab', { name: /Tacks/ }))
const tackRow = (id: string) => document.querySelector<HTMLElement>(`[data-tack-id="${id}"]`)!

describe('AgentPanel Tacks tab', () => {
  it('is a second tab beside Activity, its open count on the badge, grouped by work session', () => {
    seed([], { sessions: [work], tacks: [tack(), tack({ id: 't2', session_id: null, label: 'Loose end', status: 'resolved' })] })
    render(<AgentPanel />)
    expect(screen.getByRole('tab', { name: 'Activity' }).getAttribute('aria-selected')).toBe('true')
    const tab = screen.getByRole('tab', { name: /Tacks/ })
    expect(tab.textContent).toBe('Tacks1')
    expect(tab.title).toBe('Notes between you and the agent, on the timeline')
    openTacks()
    // The badge holds the count and the tab's title the subtitle: neither repeats above a list.
    expect(screen.queryByText('Notes between you and the agent, on the timeline')).toBeNull()
    // Clearing is tidying up inside a group, not a tab-wide last step: the
    // toolbar holds only the way to open a tack of the user's own.
    expect(document.querySelector('.agent-tacks .agent-activity-toolbar')?.textContent).toBe('New tack')
    expect(screen.getByText('Review pauses')).toBeTruthy()
    expect(screen.getByText('Long pause')).toBeTruthy()
    // A group with nothing open starts collapsed; its heading still says why.
    expect(screen.getByText('Outside a work session')).toBeTruthy()
    expect(screen.queryByText('Loose end')).toBeNull()
    expect(useAgentActivity.getState().tab).toBe('tacks')
  })

  it('shows the empty message with the retention note beneath it, and closes a list with it', () => {
    seed([], { sessions: [work], tacks: [] })
    const view = render(<AgentPanel />)
    openTacks()
    const empty = document.querySelector<HTMLElement>('.agent-tacks .agent-empty')!
    expect(within(empty).getByText('Tacks an agent leaves for your review, and the ones you add for the agent, will appear here.')).toBeTruthy()
    expect(within(empty).queryByText('Notes the agent tacked on for your review')).toBeNull()
    expect(within(empty).getByText('Tacks last for this project opening only. They are never saved or exported.')).toBeTruthy()
    expect(document.querySelector('.agent-tacks .agent-list-footnote')).toBeNull()
    expect(document.querySelector('.agent-tacks footer')).toBeNull()
    view.unmount()
    seed([], { revision: 2, sessions: [work], tacks: [tack()] })
    render(<AgentPanel />)
    expect(screen.queryByText('Notes the agent tacked on for your review')).toBeNull()
    expect(document.querySelector('.agent-tacks .agent-activity-list')!.lastElementChild?.classList.contains('agent-list-footnote')).toBe(true)
  })

  it('resolves and dismisses as decisions; a closed tack waits in its group\'s closed section to be reopened or cleared', async () => {
    seed([], { sessions: [work], tacks: [tack(), tack({ id: 't2', status: 'dismissed', label: 'Done' })] })
    render(<AgentPanel />)
    openTacks()
    const open = tackRow('t1')
    // An open row has actions, not toggles, and no status word.
    expect(open.querySelector('[aria-pressed]')).toBeNull()
    expect(open.querySelector('.agent-tack-status')).toBeNull()
    expect(within(open).queryByRole('button', { name: 'Reopen' })).toBeNull()
    // The group still has an open tack: its closed section starts collapsed.
    const toggle = screen.getByRole('button', { name: 'Closed 1' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('[data-tack-id="t2"]')).toBeNull()
    fireEvent.click(within(open).getByRole('button', { name: 'Resolve' }))
    fireEvent.click(within(open).getByRole('button', { name: 'Dismiss' }))
    fireEvent.click(toggle)
    const closed = tackRow('t2')
    expect(closed.querySelector('.agent-tack-status')!.textContent).toBe('Dismissed')
    expect(within(closed).queryByRole('button', { name: 'Resolve' })).toBeNull()
    fireEvent.click(within(closed).getByRole('button', { name: 'Reopen' }))
    await vi.waitFor(() => expect(calls('agent_tacks_set_status')).toEqual([
      { tack_ids: ['t1'], status: 'resolved' }, { tack_ids: ['t1'], status: 'dismissed' }, { tack_ids: ['t2'], status: 'open' }]))
    // The group resolves its open tacks at once, and clears only its closed ones.
    fireEvent.click(screen.getByRole('button', { name: 'Resolve all' }))
    await vi.waitFor(() => expect(calls('agent_tacks_set_status')).toHaveLength(4))
    expect(calls('agent_tacks_set_status').at(-1)).toEqual({ tack_ids: ['t1'], status: 'resolved' })
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    await vi.waitFor(() => expect(calls('agent_tacks_delete')).toEqual([{ tack_ids: ['t2'] }]))
  })

  it('a group with nothing open shows its closed tacks once expanded, without Resolve all', () => {
    seed([], { sessions: [work], tacks: [tack({ status: 'resolved' })] })
    useAgentActivity.setState({ expanded: { 'tacks-session-work': true } })
    render(<AgentPanel />)
    openTacks()
    expect(screen.getByRole('button', { name: 'Closed 1' }).getAttribute('aria-expanded')).toBe('true')
    expect(tackRow('t1').querySelector('.agent-tack-status')!.textContent).toBe('Resolved')
    expect(screen.queryByRole('button', { name: 'Resolve all' })).toBeNull()
  })

  it('converts into one recorded marker carrying label, note and anchor, then removes the tack', async () => {
    mocks.invoke.mockImplementation(async (channel: string) => channel === 'add_marker' ? 'marker-1' : channel === 'agent_tacks_delete' ? { deleted_tack_ids: ['t1'] } : { available: true, url: '', connections: [] })
    const anchored = tack({ follows: { layer_id: 'clip', src_us: 5_000_000, src_fraction: { num: 1, den: 3 }, t_us: 2_000_000 } })
    seed([], { sessions: [work], tacks: [anchored] })
    render(<AgentPanel />)
    openTacks()
    fireEvent.click(screen.getByRole('button', { name: /Long pause/ }))
    expect(screen.getByText('Keep the breath?')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Convert to marker' }))
    await vi.waitFor(() => expect(calls('agent_tacks_delete')).toEqual([{ tack_ids: ['t1'] }]))
    expect(calls('add_marker')).toEqual([{ tUs: 2_000_000, endTUs: 3_000_000, label: 'Long pause', note: 'Keep the breath?', compositionId: 'root',
      anchor: { layer: 'clip', src_us: 5_000_000, src_fraction: { num: 1, den: 3 } } }])
    const order = mocks.invoke.mock.calls.map(([c]) => c).filter(c => c === 'add_marker' || c === 'agent_tacks_delete')
    expect(order).toEqual(['add_marker', 'agent_tacks_delete'])
  })

  it('keeps the tack when the marker is refused, and converts a free tack without an anchor', async () => {
    mocks.invoke.mockImplementation(async (channel: string) => { if (channel === 'add_marker') throw new Error('refused'); return null })
    seed([], { sessions: [work], tacks: [tack()] })
    render(<AgentPanel />)
    openTacks()
    fireEvent.click(screen.getByRole('button', { name: /Long pause/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Convert to marker' }))
    await vi.waitFor(() => expect(calls('add_marker')).toHaveLength(1))
    expect(calls('add_marker')[0]).toMatchObject({ anchor: null })
    await new Promise(r => setTimeout(r, 0))
    expect(calls('agent_tacks_delete')).toEqual([])
  })

  it('lists a tack whose composition is gone, refusing locate and convert with the reason', () => {
    seed([], { sessions: [work], tacks: [
      tack({ id: 's', label: 'Gone', composition_id: null, t_us: null, end_t_us: null, outdated: true }),
    ] })
    render(<AgentPanel editor />)
    openTacks()
    expect(screen.getByText('Its composition no longer exists')).toBeTruthy()
    const locate = screen.getByRole('button', { name: 'Locate on the timeline' })
    expect(locate.hasAttribute('disabled')).toBe(true)
    expect(locate.getAttribute('title')).toMatch(/so it cannot be located or converted/)
    fireEvent.click(screen.getByRole('button', { name: /Gone/ }))
    const convert = screen.getByRole('button', { name: 'Convert to marker' })
    expect(convert.hasAttribute('disabled')).toBe(true)
    expect(convert.getAttribute('title')).toMatch(/no longer exists/)
  })

  it('locates in the editor only: seek, and reveal the followed clip', () => {
    const anchored = tack({ follows: { layer_id: 'clip', src_us: 5_000_000, t_us: 2_000_000 } })
    const clip: LayerSummary = { id: 'clip', label: 'Clip', t_start_us: 0, t_end_us: 4_000_000, kind: 'Color', color_hint: '#448', enabled: true, locked: false,
      params: { kind: 'Color', color: { mode: 'Static', value: { r: 0, g: 0, b: 0, a: 1 } }, width: 1920, height: 1080 }, effects: [] }
    useProjectStore.getState().apply(summaryFixture({ root: { id: 'root', tracks: [{ id: 'v1', kind: 'Video', label: 'V1', enabled: true, locked: false,
      muted: false, solo: false, role: null, transient: false, layers: [clip] }] } }))
    seed([], { sessions: [work], tacks: [anchored] })
    const agentView = render(<AgentPanel />)
    openTacks()
    expect(screen.queryByRole('button', { name: 'Locate on the timeline' })).toBeNull()
    agentView.unmount()
    render(<AgentPanel editor />)
    fireEvent.click(screen.getByRole('button', { name: 'Locate on the timeline' }))
    expect(mocks.reveal).toHaveBeenCalledWith('clip')
    expect(mocks.jump).toHaveBeenCalledWith(2_000_000)
    expect(useReviewFocus.getState().focus).toEqual({ kind: 'tack', id: 't1' })
  })

  it('jumps the preview in the agent view: its time only, no clip revealed', async () => {
    useProjectStore.getState().apply(summaryFixture({ root: { id: 'root' } }))
    seed([], { sessions: [work], tacks: [tack(), tack({ id: 't2', label: 'Elsewhere', composition_id: 'grp' })] })
    render(<AgentPanel />)
    openTacks()
    const [here, elsewhere] = screen.getAllByRole('button', { name: 'Move the playhead to its start' })
    expect(elsewhere!.hasAttribute('disabled')).toBe(true)
    // The app's tooltip says why, not a native title.
    expect(elsewhere!.hasAttribute('title')).toBe(false)
    const box = elsewhere!.parentElement!
    fireEvent.pointerEnter(box, { pointerType: 'mouse' }); fireEvent.mouseEnter(box); fireEvent.mouseMove(elsewhere!)
    await vi.waitFor(() => expect(screen.getByText('Doesn\'t play in the film — locate it in the editor')).toBeTruthy())
    fireEvent.click(here!)
    expect(mocks.seekLocal).toHaveBeenCalledWith('root', 2_000_000)
    expect(mocks.reveal).not.toHaveBeenCalled()
    expect(useReviewFocus.getState().focus).toEqual({ kind: 'tack', id: 't1' })
  })

  it('selectTack opens the tab, its group, a closed tack\'s section and its row', () => {
    seed([], { sessions: [work], tacks: [tack({ id: 't0', label: 'Still open' }), tack({ status: 'dismissed' })] })
    render(<AgentPanel />)
    act(() => selectTack('t1'))
    expect(screen.getByRole('tab', { name: /Tacks/ }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('Keep the breath?')).toBeTruthy()
    expect(document.querySelector('[data-tack-id="t1"]')?.getAttribute('data-selected')).toBe('true')
    fireEvent.click(within(tackRow('t1')).getByText('Long pause'))
    expect(document.querySelector('[data-tack-id="t1"]')?.getAttribute('data-selected')).toBeNull()
    expect(useReviewFocus.getState().focus).toBeNull()
  })

  it('names tacks 批注 in Chinese and never shows Tack', async () => {
    await i18n.changeLanguage('zh-CN')
    seed([], { sessions: [work], tacks: [tack()] })
    const { container } = render(<AgentPanel />)
    fireEvent.click(screen.getByRole('tab', { name: /批注/ }))
    expect(screen.getByRole('tab', { name: /批注/ }).title).toBe('你和代理在时间线上的批注')
    expect(screen.getByText('批注只保留在本次打开的项目中，不会保存或导出。')).toBeTruthy()
    expect(container.textContent).not.toMatch(/tack/i)
  })

  // ADR 0185: the user's own tacks and the conversation on any tack.
  const mine = (patch: Partial<TackView> = {}) => tack({ id: 'u1', author: 'user', session_id: null, connection_id: null, client: null,
    activity_id: null, kind: null, label: 'Too slow', body: '', awaiting: 'agent', ...patch })

  it("lists the user's tacks in a group of their own, saying whether an agent has read them, off the badge", () => {
    seed([], { sessions: [work], tacks: [tack(), mine()] })
    render(<AgentPanel />)
    // Only the agent's tack waits on the user.
    expect(screen.getByRole('tab', { name: /Tacks/ }).textContent).toBe('Tacks1')
    openTacks()
    expect(screen.getByText('Your tacks')).toBeTruthy()
    const row = tackRow('u1')
    expect(row.textContent).toContain('Agent has not read it yet')
    expect(row.querySelector('[aria-label="Your tack"]')).toBeTruthy()
  })

  it('opens to the conversation, and the reply box sends the draft and keeps a refused one', async () => {
    seed([], { sessions: [work], tacks: [mine({ seen_at: 'then', awaiting: 'user', replies: [
      { author: 'user', body: 'Also trim the end', at: '', client: null, seen_at: 'then' },
      { author: 'user', body: 'One more check', at: '', client: null, seen_at: null },
      { author: 'agent', body: 'Cut it to 0.3 s', at: '', client: 'Test client', seen_at: null },
      { author: 'agent', body: 'Trimmed the tail too', at: '', client: 'Test client', seen_at: null },
    ] })] })
    render(<AgentPanel />)
    openTacks()
    const row = tackRow('u1')
    expect(row.textContent).toContain('Agent replied')
    fireEvent.click(within(row).getByText('Too slow'))
    const thread = row.querySelector('.agent-tack-thread')!
    expect([...thread.querySelectorAll('li')].map(li => ({
      author: li.querySelector('.agent-tack-message-author')?.textContent ?? null,
      seen: li.querySelector('.agent-tack-message-seen')?.getAttribute('aria-label') ?? null,
      grouped: li.hasAttribute('data-grouped'),
      body: li.querySelector('p')?.textContent,
    }))).toEqual([
      { author: 'You', seen: 'Agent has read it', grouped: false, body: 'Too slow' },
      { author: null, seen: 'Agent has read it', grouped: true, body: 'Also trim the end' },
      { author: null, seen: 'Agent has not read it yet', grouped: true, body: 'One more check' },
      { author: 'Test client', seen: null, grouped: false, body: 'Cut it to 0.3 s' },
      { author: null, seen: null, grouped: true, body: 'Trimmed the tail too' },
    ])
    const box = within(row).getByTestId('tack-reply-text') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'Better, one more frame' } })
    fireEvent.click(within(row).getByRole('button', { name: 'Send' }))
    await vi.waitFor(() => expect(calls('agent_tacks_reply')).toEqual([{ tack_id: 'u1', body: 'Better, one more frame' }]))
    await vi.waitFor(() => expect(box.value).toBe(''))
    mocks.invoke.mockRejectedValueOnce(new Error('refused'))
    fireEvent.change(box, { target: { value: 'Kept' } })
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true })
    await vi.waitFor(() => expect(calls('agent_tacks_reply')).toHaveLength(2))
    // The refused send has settled once Send is enabled again, or once the
    // draft is gone (an empty draft keeps Send disabled).
    const send = within(row).getByRole('button', { name: 'Send' }) as HTMLButtonElement
    await vi.waitFor(() => expect(box.value === '' || !send.disabled).toBe(true))
    expect(box.value).toBe('Kept')
  })

  it('shows Back to latest when scrolled up and pins to the bottom on send', async () => {
    const initial = mine({ replies: [{ author: 'agent', body: 'First reply', at: '', client: 'Test client', seen_at: null }] })
    seed([], { sessions: [work], tacks: [initial] })
    render(<AgentPanel />)
    openTacks()
    const row = tackRow('u1')
    fireEvent.click(within(row).getByText('Too slow'))
    const thread = row.querySelector<HTMLOListElement>('.agent-tack-thread')!
    let scrollHeight = 600
    Object.defineProperty(thread, 'scrollHeight', { configurable: true, get: () => scrollHeight })
    Object.defineProperty(thread, 'clientHeight', { configurable: true, get: () => 200 })

    // Scrolled up: Back-to-latest pill appears and jumps back on click.
    thread.scrollTop = 0
    fireEvent.scroll(thread)
    const latest = within(row).getByTestId('tack-thread-latest')
    fireEvent.click(latest)
    expect(thread.scrollTop).toBe(600)
    expect(within(row).queryByTestId('tack-thread-latest')).toBeNull()

    // Scrolled up again when sending: sending re-pins and follows the newly appended message.
    thread.scrollTop = 0
    fireEvent.scroll(thread)
    expect(within(row).getByTestId('tack-thread-latest')).toBeTruthy()
    const box = within(row).getByTestId('tack-reply-text') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'Follow up' } })
    fireEvent.click(within(row).getByRole('button', { name: 'Send' }))
    await vi.waitFor(() => expect(box.value).toBe(''))
    scrollHeight = 720
    act(() => seed([], { revision: 2, sessions: [work], tacks: [mine({ replies: [
      ...initial.replies,
      { author: 'user', body: 'Follow up', at: '', client: null, seen_at: null },
    ] })] }))
    expect(thread.scrollTop).toBe(720)
    expect(within(row).queryByTestId('tack-thread-latest')).toBeNull()
  })
})

describe('AgentPanel Tacks tab — states and the review focus', () => {
  const S = 1_000_000
  const clip = (id: string, label: string): LayerSummary => ({
    id, label, t_start_us: 0, t_end_us: 4 * S, kind: 'Color', color_hint: '#448', enabled: true, locked: false,
    params: { kind: 'Color', color: { mode: 'Static', value: { r: 0, g: 0, b: 0, a: 1 } }, width: 1920, height: 1080 }, effects: [],
  })
  beforeEach(() => {
    useProjectStore.getState().apply(summaryFixture({ root: { duration_us: 10 * S, tracks: [{ id: 'v1', kind: 'Video', label: 'V1', enabled: true, locked: false,
      muted: false, solo: false, role: null, transient: false, layers: [clip('interview', 'Interview'), clip('broll', 'B-roll')] }] } }))
  })
  const placed = (patch: Partial<TackView> = {}) => tack({ composition_id: ROOT_ID, range: { composition_id: ROOT_ID, t_us: 2 * S, end_t_us: 3 * S }, ...patch })
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-tack-id="${id}"]`)!

  it('badges an open outdated tack, explaining why, and only while it is open', () => {
    seed([], { sessions: [work], tacks: [placed({ outdated: true }), placed({ id: 't2', label: 'Closed', outdated: true, status: 'resolved' })] })
    useAgentActivity.setState({ expanded: { 'tacks-session-work': true, 'tacks-closed-work': true } })
    render(<AgentPanel />)
    openTacks()
    const badge = row('t1').querySelector<HTMLElement>('.agent-tack-outdated')!
    expect(badge.textContent).toBe('Content changed')
    expect(badge.title).toMatch(/What plays in its range changed after the agent wrote it/)
    expect(row('t2').querySelector('.agent-tack-outdated')).toBeNull()
  })

  it('sorts a tack whose composition is gone to the foot of its group, and lists an outdated one in place', () => {
    seed([], { sessions: [work], tacks: [
      placed({ id: 'gone', label: 'Gone', composition_id: null, t_us: null, end_t_us: null, outdated: true }),
      placed({ id: 'outdated', label: 'Outdated', t_us: 5 * S, end_t_us: 6 * S, outdated: true }),
      placed({ id: 'here', label: 'Here' }),
    ] })
    render(<AgentPanel editor />)
    openTacks()
    const ids = [...document.querySelectorAll<HTMLElement>('[data-tack-id]')].map(r => r.dataset.tackId)
    expect(ids).toEqual(['here', 'outdated', 'gone'])
    expect(row('outdated').textContent).toContain('00:00:05:00 – 00:00:06:00')
    expect(row('outdated').querySelector<HTMLButtonElement>('[aria-label="Locate on the timeline"]')!.disabled).toBe(false)
    expect(row('gone').textContent).toContain('Its composition no longer exists')
    // Not locatable, but still closable.
    expect(row('gone').querySelector<HTMLButtonElement>('[aria-label="Locate on the timeline"]')!.disabled).toBe(true)
    fireEvent.click(row('gone').querySelector<HTMLButtonElement>('[aria-label="Resolve"]')!)
    expect(calls('agent_tacks_set_status')).toEqual([{ tack_ids: ['gone'], status: 'resolved' }])
  })

  it('a row click focuses its tack, a hover names it, Esc in the panel lets the focus go', () => {
    seed([], { sessions: [work], tacks: [placed()] })
    render(<AgentPanel />)
    openTacks()
    fireEvent.mouseEnter(row('t1'))
    expect(useReviewFocus.getState().hover).toEqual({ kind: 'tack', id: 't1' })
    fireEvent.mouseLeave(row('t1'))
    expect(useReviewFocus.getState().hover).toBeNull()
    const main = screen.getByRole('button', { name: /Long pause/ })
    fireEvent.click(main)
    expect(useReviewFocus.getState().focus).toEqual({ kind: 'tack', id: 't1' })
    expect(row('t1').dataset.selected).toBe('true')
    expect(main.getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(main, { key: 'Escape' })
    expect(useReviewFocus.getState().focus).toBeNull()
    expect(row('t1').dataset.selected).toBeUndefined()
    // Pressing elsewhere in the Tacks panel (group heading, blank space) also releases tack focus.
    act(() => selectTack('t1'))
    expect(row('t1').dataset.selected).toBe('true')
    fireEvent.pointerDown(screen.getByRole('button', { name: /Review pauses/ }))
    expect(useReviewFocus.getState().focus).toBeNull()
    expect(row('t1').dataset.selected).toBeUndefined()
  })

  it('keeps one tack open at a time, preserves drafts across switches, and refocuses on card interaction', () => {
    const t1 = placed({ id: 't1', label: 'First note', body: 'Body one' })
    const t2 = placed({ id: 't2', label: 'Second note', body: 'Body two' })
    seed([], { sessions: [work], tacks: [t1, t2] })
    render(<AgentPanel editor />)
    openTacks()

    // Opening t1 focuses it; typing a draft is preserved across accordion switches.
    fireEvent.click(within(row('t1')).getByText('First note'))
    expect(row('t1').querySelector('.agent-tack-details')).toBeTruthy()
    expect(useReviewFocus.getState().focus).toEqual({ kind: 'tack', id: 't1' })
    fireEvent.change(within(row('t1')).getByTestId('tack-reply-text'), { target: { value: 'Half-written' } })

    // Opening t2 closes t1 and moves focus to t2.
    fireEvent.click(within(row('t2')).getByText('Second note'))
    expect(row('t1').querySelector('.agent-tack-details')).toBeNull()
    expect(row('t2').querySelector('.agent-tack-details')).toBeTruthy()
    expect(useReviewFocus.getState().focus).toEqual({ kind: 'tack', id: 't2' })

    // Releasing focus via Esc keeps t2 open; interacting inside its card refocuses t2.
    fireEvent.keyDown(within(row('t2')).getByRole('button', { name: /Second note/ }), { key: 'Escape' })
    expect(useReviewFocus.getState().focus).toBeNull()
    expect(row('t2').querySelector('.agent-tack-details')).toBeTruthy()
    fireEvent.pointerDown(within(row('t2')).getByTestId('tack-reply-text'))
    expect(useReviewFocus.getState().focus).toEqual({ kind: 'tack', id: 't2' })

    // Locating collapsed t1 while t2 is open closes t2 so focus and open card stay aligned.
    fireEvent.click(within(row('t1')).getByRole('button', { name: 'Locate on the timeline' }))
    expect(row('t2').querySelector('.agent-tack-details')).toBeNull()
    expect(useReviewFocus.getState().focus).toEqual({ kind: 'tack', id: 't1' })

    // Reopening t1 restores its unsent draft; deleting t1 drops it.
    fireEvent.click(within(row('t1')).getByText('First note'))
    expect((within(row('t1')).getByTestId('tack-reply-text') as HTMLTextAreaElement).value).toBe('Half-written')
    act(() => seed([], { revision: 2, sessions: [work], tacks: [t2] }))
    expect(useAgentActivity.getState().tackDrafts).toEqual({})
  })

  it('a tab that does not list tacks lets the tack focus go', () => {
    seed([], { sessions: [work], tacks: [placed()] })
    render(<AgentPanel />)
    act(() => selectTack('t1'))
    fireEvent.click(screen.getByRole('tab', { name: 'Activity' }))
    expect(useReviewFocus.getState().focus).toBeNull()
  })
})

describe('Tack terms', () => {
  it('names the tack states in Chinese with the agreed words', async () => {
    await i18n.changeLanguage('zh-CN')
    expect([i18n.t('tacks.outdated'), i18n.t('tacks.state_unplaced')])
      .toEqual(['内容已修改', '所在的合成已不存在'])
    await i18n.changeLanguage('en-US')
  })
})
