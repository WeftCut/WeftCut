import { beforeEach, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { createExportJobController } from './exportJobController';
import { faultCause, jobFaults } from '../../shared/exportFault';
import { ExportFaultError } from '../../shared/exportFaultError';
import { failedState } from '../panels/ExportPanel';
import i18n from '../i18n';

const mock = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  invoke: vi.fn(), summary: vi.fn(), onState: undefined as undefined | ((state: unknown) => void),
  runner: { state: () => null as unknown, discard: async () => { }, run: async (_request: unknown, _abort: AbortController) => { }, retry: async () => { },
    runStills: async (_request: unknown, _signal: AbortSignal): Promise<unknown[]> => [] },
}));
vi.mock('@/bridge/ipc', () => ({ invoke: mock.invoke }));
vi.mock('@/bridge/events', () => ({
listen: async (name: string, callback: (event: { payload: unknown }) => void) => {
    mock.listeners.set(name, callback);
    return () => { mock.listeners.delete(name); };
  }
}));
vi.mock('../ipc', () => ({ projectSummary: mock.summary }));
vi.mock('./exportRunner', () => ({ createExportRunner: (deps: { onState: (state: unknown) => void }) => {
  mock.onState = deps.onState;
  return {
    state: () => mock.runner.state(), discard: () => mock.runner.discard(),
    run: (request: unknown, abort: AbortController) => mock.runner.run(request, abort), retry: () => mock.runner.retry(),
    runStills: (request: unknown, signal: AbortSignal) => mock.runner.runStills(request, signal),
  };
} }));

beforeEach(() => {
  mock.listeners.clear(); mock.invoke.mockReset(); mock.summary.mockReset();
  mock.runner.state = () => null; mock.runner.discard = async () => { };
  mock.runner.run = async () => { }; mock.runner.retry = async () => { }; mock.runner.runStills = async () => [];
});
const onJob = vi.fn();
const controller = () => createExportJobController({
  proxyStateRef: { current: new Map() }, decodeProbeMemo: { current: new Map() },
  t: vi.fn() as unknown as TFunction, onState: vi.fn(), onBegin: vi.fn(), onJob,
});

it('renews readiness after a workspace replacement without requiring the editor to remount', async () => {
  let generation = 1;
  mock.invoke.mockImplementation(async channel => channel === 'export_job_session' ? { root_id: 'root', generation } : undefined);
  mock.summary.mockResolvedValue({ root_id: 'root' });
  const c = controller(); await c.mount();
  expect(mock.invoke).toHaveBeenCalledWith('export_job_ready', expect.objectContaining({ generation: 1 }));
  mock.listeners.get('project:workspace-changing')!({ payload: {} });
  generation = 2;
  mock.listeners.get('export:session_ready')!({ payload: {} });
  await vi.waitFor(() => expect(mock.invoke).toHaveBeenCalledWith('export_job_ready', expect.objectContaining({ generation: 2 })));
  await c.dispose();
});

it('subscribes before hydration and recovers if mounting races an in-flight project open', async () => {
  let opening = true;
  // Read at the first hydration call; an expect thrown there would be taken
  // for the busy project and swallowed.
  let subscribedAtHydration: boolean | undefined;
  mock.invoke.mockImplementation(async channel => {
    if (channel === 'export_job_session') {
      subscribedAtHydration ??= mock.listeners.has('export:run');
      if (opening) throw new Error('project_busy');
      return { root_id: 'new-root', generation: 3 };
    }
  });
  mock.summary.mockResolvedValue({ root_id: 'new-root' });
  const log = vi.spyOn(console, 'error').mockImplementation(() => { });
  const c = controller();
  try {
    await c.mount(); opening = false;
    expect(subscribedAtHydration).toBe(true);
    mock.listeners.get('export:session_ready')!({ payload: {} });
    await vi.waitFor(() => expect(mock.invoke).toHaveBeenCalledWith('export_job_ready', expect.objectContaining({ root_id: 'new-root', generation: 3 })));
  } finally { await c.dispose(); log.mockRestore(); }
});

const job = (job_id: string) => ({ job_id, renderer_token: '', state: 'preparing' }) as never;
const emit = (name: string, payload: unknown) => mock.listeners.get(name)!({ payload });
const updatesFor = (id: string) => mock.invoke.mock.calls
  .filter(([channel, args]) => channel === 'export_job_update' && args.job_id === id).map(([, args]) => args.update.state);
// A run that ends only when its abort fires, as a cancelled export does.
const runUntilAborted = () => { mock.runner.run = (_request, abort) => new Promise(resolve => abort.signal.aborted ? resolve() : abort.signal.addEventListener('abort', () => resolve())); };
async function mountedWithToken() {
  mock.invoke.mockImplementation(async channel => channel === 'export_job_session' ? { root_id: 'root', generation: 0 } : undefined);
  mock.summary.mockResolvedValue({ root_id: 'root' });
  const c = controller(); await c.mount();
  const token = mock.invoke.mock.calls.find(([channel]) => channel === 'export_job_ready')![1].renderer_token as string;
  return { c, run: (id: string) => emit('export:run', { ...(job(id) as object), renderer_token: token }), cancel: (id: string) => emit('export:cancel', { job_id: id, renderer_token: token }) };
}

it('reports a queued admission as queued with its holders, then admission as preparing', async () => {
  runUntilAborted();
  const { c, run, cancel } = await mountedWithToken();
  run('q');
  const holders = [{ kind: 'proxy', media_id: 'm-1', mib: 900, threads: 1 }];
  mock.onState!({ kind: 'preparing', labels: ['waiting'], message: 'waiting', queued: { reason: 'busy', holders } });
  mock.onState!({ kind: 'preparing', labels: [] });
  const updates = () => mock.invoke.mock.calls.filter(([channel, args]) => channel === 'export_job_update' && args.job_id === 'q').map(([, args]) => args.update);
  await vi.waitFor(() => expect(updates()).toHaveLength(2));
  expect(updates()).toEqual([{ state: 'queued', queued: { reason: 'busy', holders } }, { state: 'preparing' }]);
  cancel('q');
  await vi.waitFor(() => expect(updatesFor('q')).toContain('cancelled'));
  await c.dispose();
});

// Main stops the native stages between these two messages; a stage failing
// under that stop must find the run already aborted.
it('aborts the run when main publishes cancelling, before export:cancel arrives', async () => {
  let signal: AbortSignal | undefined;
  mock.runner.run = (_request, abort) => { signal = abort.signal; return new Promise(resolve => abort.signal.addEventListener('abort', () => resolve())); };
  const { c, run, cancel } = await mountedWithToken();
  run('a');
  await vi.waitFor(() => expect(signal).toBeDefined());
  const cancelling = { ...(job('a') as object), state: 'rendering', phase: 'cancelling', cancelled_by: { kind: 'user' } };
  emit('export:status', cancelling);
  expect(signal!.aborted).toBe(true);
  // The log mirror learns who cancelled from the same message, unbatched.
  expect(onJob).toHaveBeenLastCalledWith(cancelling);
  cancel('a');
  await vi.waitFor(() => expect(updatesFor('a')).toEqual(['cancelled']));
  await c.dispose();
});

// Main may answer the terminal update before its status event arrives; the
// job is still reported terminal once (a second report is `stale_renderer`).
it('reports a cancelled job terminal once', async () => {
  runUntilAborted();
  const { c, run, cancel } = await mountedWithToken();
  run('a'); cancel('a');
  await vi.waitFor(() => expect(updatesFor('a')).toContain('cancelled'));
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(updatesFor('a')).toEqual(['cancelled']);
  await c.dispose();
});

it('reports a cancelled job terminal once when its status event lands before main answers', async () => {
  runUntilAborted();
  const { c, run, cancel } = await mountedWithToken();
  const answered = mock.invoke.getMockImplementation()!;
  let answer!: () => void;
  mock.invoke.mockImplementation((channel: string, args: unknown) => channel === 'export_job_update'
    ? new Promise<void>(resolve => { answer = resolve; }) : answered(channel, args));
  run('a'); cancel('a');
  await vi.waitFor(() => expect(updatesFor('a')).toEqual(['cancelled']));
  emit('export:status', { ...(job('a') as object), state: 'cancelled' });
  answer();
  // Dispose waits for every queued step and settles the job once more.
  await c.dispose();
  expect(updatesFor('a')).toEqual(['cancelled']);
});

// Work queued for a cancelled job never reports for the job that follows it.
it('never reports a cancelled job\'s outcome against the next job', async () => {
  runUntilAborted();
  const { c, run, cancel } = await mountedWithToken();
  let release!: () => void;
  let discards = 0;
  mock.runner.discard = () => ++discards === 2 ? new Promise<void>(resolve => { release = resolve; }) : Promise.resolve();
  run('a'); cancel('a');
  await vi.waitFor(() => expect(discards).toBe(2));
  emit('export:status', { ...(job('a') as object), state: 'cancelled' });
  let finishB!: () => void;
  mock.runner.run = () => new Promise<void>(resolve => { finishB = resolve; });
  run('b');
  release();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(updatesFor('b')).toEqual([]);
  mock.runner.state = () => ({ kind: 'complete', payload: { durationUs: 1 } });
  await vi.waitFor(() => expect(finishB).toBeTypeOf('function'));
  finishB();
  await vi.waitFor(() => expect(updatesFor('b')).toEqual(['completed']));
  await c.dispose();
});

// A UI export main refuses because a Motif cannot render fails before any run;
// its `message` is the agent's wording, so the panel shows the locale's.
it('shows a Motif refusal in the UI language, not the agent-facing message', async () => {
  for (const lng of ['en-US', 'zh-CN']) {
    const t = i18n.getFixedT(lng);
    const onState = vi.fn();
    mock.invoke.mockImplementation(async channel => channel === 'export_job_session' ? { root_id: 'root', generation: 0 } : undefined);
    mock.summary.mockResolvedValue({ root_id: 'root' });
    const c = createExportJobController({
      proxyStateRef: { current: new Map() }, decodeProbeMemo: { current: new Map() }, t, onState, onBegin: vi.fn(),
    });
    await c.mount();
    const motifs = [
      { motif_id: 'gone', status: 'missing', diagnostic: 'Motifs/gone/ is missing' },
      { motif_id: 'held', status: 'untrusted', diagnostic: 'not trusted on this machine' },
    ];
    emit('export:status', { ...(job('m') as object), state: 'failed', error: { code: 'motif_unavailable', error: 'MotifUnavailable', motif_ids: motifs.map(m => m.motif_id), motifs, message: "Motif 'gone' is missing (no folder); a clip in the export uses it, so nothing was exported" } });
    const detail = (onState.mock.calls.at(-1)![0] as { kind: string; detail: string });
    expect(detail.kind, lng).toBe('error');
    // The locale's sentence, naming each Motif with the status word of Insert > Motifs….
    expect(i18n.exists('export.failed_motif_unavailable', { lng, count: 2 }), lng).toBe(true);
    expect(detail.detail, lng).not.toContain('layer');
    for (const m of motifs) {
      expect(detail.detail, lng).toContain(m.motif_id);
      expect(detail.detail, lng).toContain(t(`motif_picker.status.${m.status}`));
    }
    expect(detail.detail, lng).toBe(t('export.failed_motif_unavailable', {
      count: 2, motifs: motifs.map(m => t('export.failed_motif_item', { motif: m.motif_id, status: t(`motif_picker.status.${m.status}`) })).join(t('export.list_separator')),
    }));
    await c.dispose();
  }
});

// `render_frames` answers with a message only: a fault's cause names its ids,
// and the lower layer's words (a Motif script's error) must follow it.
it('a render_frames failure with a fault answers its cause and its own words', async () => {
  mock.invoke.mockImplementation(async channel => channel === 'export_job_session' ? { root_id: 'root', generation: 1 } : undefined);
  mock.summary.mockResolvedValue({ root_id: 'root' });
  const fault = { error: 'MotifFrameFailed', motif_id: 'lower-third', layer_id: 'layer-m', t_us: 1_000_000, cause: 'content', detail: 'frame(t) threw: boom' } as const;
  mock.runner.runStills = async () => { throw new ExportFaultError(fault); };
  const c = controller(); await c.mount();
  const token = mock.invoke.mock.calls.find(([channel]) => channel === 'export_job_ready')![1].renderer_token as string;
  emit('render_frames:run', { request_id: 'r1', renderer_token: token, times_us: [1_000_000], width: 320, sheet: false, settings: {} });
  await vi.waitFor(() => expect(mock.invoke).toHaveBeenCalledWith('export_job_stills', expect.objectContaining({ request_id: 'r1' })));
  const answer = mock.invoke.mock.calls.find(([channel]) => channel === 'export_job_stills')![1] as { error: string };
  expect(answer.error).toBe(`${faultCause(fault)}: ${fault.detail}`);
  await c.dispose();
});

// A job record without a kind it knows still names its failure in the UI
// language, its words kept as the detail.
it('words a failure that carries no kind in the UI language', () => {
  for (const lng of ['en-US', 'zh-CN']) {
    const t = i18n.getFixedT(lng);
    expect(failedState(t, jobFaults(undefined)).detail, lng).toBe(t('export.fault.export_failed'));
    expect(failedState(t, jobFaults({ code: 'encoder_failed', message: 'pipe closed' })).detail, lng).toBe(`${t('export.fault.export_failed')}\npipe closed`);
  }
  expect(i18n.getFixedT('zh-CN')('export.fault.export_failed')).not.toBe(i18n.getFixedT('en-US')('export.fault.export_failed'));
});
