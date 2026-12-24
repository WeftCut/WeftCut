import { BUILTIN_EXPORT_PRESETS, exportPresetValues, type ExportPresetPreferences } from '../shared/export-presets';
import { mergeSettings } from '../shared/exportSettings';
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExportJobs, drawsAnything, exportBasename, exportedMotifIds, exportNameIssue, exportPathExists, suggestExportName } from './exportJobs';
import { recordDerivativeJob, resetDerivativeJobs } from './state/derivative-jobs';
import { exportRefusal } from './mcp/exportTools';
import { blankProject, rootComposition, type AudioParams, type Layer, type LayerParams, type MediaItem, type Project } from './state/model';
import { audioParams, imageOverlayParams, mediaItemTemplate, videoClipParams } from './state/mutations/media';
import { colorParams } from './state/mutations/add';
import { createPoolFiles } from './state/poolFiles';
import { memDisk } from './state/__tests__/fixtures/memDisk';
import { seededGen } from './state/ids';
import { withGroup } from './state/__tests__/fixtures/project';
import type { TsActorHost } from './state/ts-actor-host';
import type { ExportRun } from '../shared/exportJob';
import type { UnavailableMotif } from '../shared/motifs/projectMotifs';
import { motifLayerParams } from './state/mutations/motif';
import { QUIT_EXPORT_DRAIN_MS } from '../shared/tuning';
import { readFileSync } from 'node:fs';
import { decodeExportFault, faultMessage, faultsMessage, faultsOf, jobFaults, type ExportFault } from '../shared/exportFault';
import { EXPORT_FAULT_FIXTURES } from '../shared/testing/exportFaults';

/** What native/src/export/fault.rs writes, and the fault each message is. */
const NATIVE: Array<{ message: string; fault: ExportFault }> = JSON.parse(readFileSync('fixtures/export-fault-golden.json', 'utf8'));

const cleanup: string[] = [];
const USER = { kind: 'user' } as const;
const READY_TIMEOUT_MS = 40;
const flushMicrotasks = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
/** A colour layer over [0, `endUs`) on the root's last track: something a
 *  video export draws, so the start gate finds material. */
function backdrop(project: Project, endUs = rootComposition(project).duration_us): Layer {
  const layer = { id: crypto.randomUUID(), label: null, t_start_us: 0, t_end_us: endUs, enabled: true, locked: false, metadata: {},
    params: colorParams({ r: 0, g: 0, b: 0, a: 255 }, 64, 64), effects: [] } as unknown as Layer;
  rootComposition(project).tracks.at(-1)!.layers.push(layer);
  return layer;
}
it('suggests an unused numbered name without creating or replacing any file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'weftcut-export-name-'));
  cleanup.push(dir);
  for (const name of ['clip.mp4', 'clip (1).mp4', 'clip (2).mp4', 'clip (3).mov']) {
    await fs.writeFile(path.join(dir, name), 'existing output');
  }
  expect(await suggestExportName(path.join(dir, 'clip.mp4'))).toBe('clip (3)');
  expect(await exportPathExists(path.join(dir, 'clip (3).mp4'))).toBe(false);
  expect(await fs.readFile(path.join(dir, 'clip.mp4'), 'utf8')).toBe('existing output');
});
it('distinguishes absent output files from filesystem failures during filename checks', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'weftcut-filename-check-'));
  cleanup.push(dir);
  const output = path.join(dir, 'clip.mp4');
  expect(await exportPathExists(output)).toBe(false);
  await fs.writeFile(output, 'existing output');
  expect(await exportPathExists(output)).toBe(true);
  for (const code of ['EACCES', 'EIO', 'ENOTDIR']) {
    const error = Object.assign(new Error('Cannot read output entry'), { code });
    const stat = vi.spyOn(fs, 'lstat').mockRejectedValueOnce(error);
    try { await expect(exportPathExists(output)).rejects.toBe(error); }
    finally { stat.mockRestore(); }
  }
});
afterEach(async () => { vi.useRealTimers(); await Promise.all(cleanup.splice(0).map(p => fs.rm(p, { recursive: true, force: true }))); });
async function setup(exportPreferences?: () => ExportPresetPreferences, installFolder?: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'weftcut-export-test-')); cleanup.push(dir);
  const project = blankProject(() => crypto.randomUUID(), 'Project');
  rootComposition(project).duration_us = 1_000_000;
  backdrop(project);
  let opened = { dir } as { dir: string } | null;
  const handleInvoke = vi.fn(async (_channel: string, _args?: unknown): Promise<unknown> => null);
  const host = { actor: { snapshot: () => project }, openedProject: () => opened, handleInvoke } as unknown as TsActorHost;
  const send = vi.fn();
  const native = vi.fn(async (channel: string, args: Record<string, unknown>): Promise<unknown> => {
    if (channel === 'export_prepare_output') { const p = path.join(dir, '.staged.mp4'); await fs.writeFile(p, ''); return p; }
    if (channel === 'export_publish_output') { await fs.writeFile(String(args.output), 'complete'); return args.output; }
    return null;
  });
  const jobs = new ExportJobs({ host: () => host, send, native, readyTimeoutMs: READY_TIMEOUT_MS, exportPreferences, installFolder });
  const ready = () => jobs.rendererReady('renderer', project.root_id);
  const run = () => send.mock.calls.find(([event]) => event === 'export:run')![1] as ExportRun;
  return { jobs, dir, project, send, native, ready, run, handleInvoke, open: (to: string) => { opened = { dir: to }; }, close: () => { opened = null; } };
}

it('admits one of two agent requests racing through their plans and refuses the other as busy', async () => {
  const s = await setup(); s.ready();
  const results = await Promise.allSettled([s.jobs.start({ request_id: 'one' }), s.jobs.start({ request_id: 'two' })]);
  const admitted = results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
  const refused = results.flatMap(r => r.status === 'rejected' ? [r.reason] : []);
  expect(admitted).toHaveLength(1);
  expect(refused).toEqual([expect.objectContaining({ code: 'export_busy' })]);
  expect(s.native.mock.calls.filter(([c]) => c === 'export_begin')).toHaveLength(1);
  await s.jobs.cancel(admitted[0].job_id, USER); await s.jobs.update(admitted[0].job_id, 'renderer', { state: 'cancelled' });
});

it('deduplicates before busy/default resolution and retains terminal records', async () => {
  const s = await setup(); s.ready();
  const a = s.jobs.start({ request_id: 'one' }), b = s.jobs.start({ request_id: 'one' });
  const job = await a; expect(await b).toEqual(job);
  await expect(s.jobs.start({ request_id: 'two' })).rejects.toMatchObject({ code: 'export_busy' });
  expect(s.native.mock.calls.filter(([c]) => c === 'export_begin')).toHaveLength(1);
  await expect(s.jobs.start({ request_id: 'one', settings: { codec: 'hevc' } })).rejects.toMatchObject({ code: 'request_id_conflict' });
  const actual = await s.jobs.publish(job.job_id, 'renderer');
  await s.jobs.update(job.job_id, 'renderer', { state: 'completed' });
  s.close();
  expect((await s.jobs.start({ request_id: 'one' })).output_path).toBe(actual);
  expect(s.jobs.status()).toBeNull();
});

it('waits for the matching renderer and rejects stale ownership', async () => {
  const s = await setup(); const job = await s.jobs.start({});
  expect(job.phase).toBe('waiting_for_renderer'); expect(s.send.mock.calls.some(([c]) => c === 'export:run')).toBe(false);
  expect(() => s.jobs.rendererReady('bad', 'different')).toThrow('another project');
  s.ready(); expect(s.run().job_id).toBe(job.job_id);
  await s.jobs.update(job.job_id, 'renderer', { state: 'finalizing', phase: 'mux' });
  expect(s.jobs.status(job.job_id)).toMatchObject({ phase: 'mux', can_cancel: true, can_retry: false });
  await expect(s.jobs.publish(job.job_id, 'bad')).rejects.toMatchObject({ code: 'stale_renderer' });
  await s.jobs.cancel(job.job_id, USER); await s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
});

it('get_export_status { wait_s }: wakes on a state change, not on progress, and at once when terminal', async () => {
  const s = await setup(); s.ready(); const job = await s.jobs.start({});
  await s.jobs.update(job.job_id, 'renderer', { state: 'rendering', progress: 0.1 });
  vi.useFakeTimers();
  const wait = 5_000;
  const woke = vi.fn();
  void s.jobs.waitForStateChange(job.job_id, wait).then(woke);
  await s.jobs.update(job.job_id, 'renderer', { state: 'rendering', progress: 0.5 });
  await vi.advanceTimersByTimeAsync(wait - 1);
  expect(woke).not.toHaveBeenCalled();
  await s.jobs.update(job.job_id, 'renderer', { state: 'finalizing', phase: 'mux' });
  await flushMicrotasks();
  expect(woke).toHaveBeenCalledOnce();
  expect(s.jobs.status(job.job_id)?.state).toBe('finalizing');
  // Without a change the wait ends when it elapses, and not before.
  const elapsed = vi.fn();
  void s.jobs.waitForStateChange(undefined, 30).then(elapsed);
  await vi.advanceTimersByTimeAsync(29);
  expect(elapsed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(elapsed).toHaveBeenCalledOnce();
  await s.jobs.cancel(job.job_id, USER); await s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
  // A terminal job does not sit out the wait it was given: no clock moves.
  const answered = vi.fn();
  void s.jobs.waitForStateChange(job.job_id, wait).then(answered);
  await flushMicrotasks();
  expect(answered).toHaveBeenCalledOnce();
});

it('a job waiting for admission reads queued with its holders, and get_export_status { wait_s } wakes when it is admitted', async () => {
  const s = await setup(); s.ready(); const job = await s.jobs.start({});
  const proxy = { kind: 'proxy', media_id: 'm-1', mib: 900, threads: 1 };
  let woke = false;
  const entering = s.jobs.waitForStateChange(job.job_id, 5_000).then(() => { woke = true; });
  await s.jobs.update(job.job_id, 'renderer', { state: 'queued', queued: { reason: 'busy', holders: [proxy] } });
  await entering; expect(woke).toBe(true);
  expect(s.jobs.status(job.job_id)).toMatchObject({ state: 'queued', phase: 'queued', can_cancel: true, queued: { reason: 'busy', holders: [proxy] } });
  // A new holder list while still queued is no state change.
  woke = false;
  const admitted = s.jobs.waitForStateChange(undefined, 5_000).then(() => { woke = true; });
  await s.jobs.update(job.job_id, 'renderer', { state: 'queued', queued: { reason: 'busy', holders: [proxy, { kind: 'waveform', mib: 128, threads: 1 }] } });
  await new Promise(r => setTimeout(r, 10));
  expect(woke).toBe(false);
  expect(s.jobs.latest()?.queued?.holders).toHaveLength(2);
  await s.jobs.update(job.job_id, 'renderer', { state: 'rendering', progress: 0 });
  await admitted;
  expect(s.jobs.status(job.job_id)).toMatchObject({ state: 'rendering' });
  expect(s.jobs.status(job.job_id)).not.toHaveProperty('queued');
  await s.jobs.cancel(job.job_id, USER); await s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
});

it('an explicit path into the project\'s own output/ creates that folder; any other missing folder still refuses', async () => {
  const s = await setup(); s.ready();
  const output = path.join(s.dir, 'output');
  await expect(fs.stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(s.jobs.start({ output_path: path.join(output, 'nested', 'cut.mp4') })).rejects.toMatchObject({ code: 'output_parent_missing' });
  await expect(fs.stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(s.jobs.start({ output_path: path.join(s.dir, 'other', 'cut.mp4') })).rejects.toMatchObject({ code: 'output_parent_missing', data: { path: path.join(s.dir, 'other') } });
  const job = await s.jobs.start({ output_path: path.join(output, 'cut.mp4') });
  expect(job).toMatchObject({ state: 'preparing', output_path: path.join(output, 'cut.mp4') });
  expect((await fs.stat(output)).isDirectory()).toBe(true);
  await s.jobs.cancel(job.job_id, USER); await s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
});

it('keeps admission during cancellation until the renderer acknowledges cleanup', async () => {
  const s = await setup(); s.ready(); const job = await s.jobs.start({});
  await s.jobs.cancel(job.job_id, USER); expect(s.jobs.isActive()).toBe(true);
  expect(() => s.jobs.assertWritable()).toThrow('export');
  await s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
  expect(s.jobs.isActive()).toBe(false);
  expect(await s.jobs.cancel(job.job_id, USER)).toMatchObject({ state: 'cancelled' });
});

it('ends a cancelled job cancelled, adopting no later state or failure the renderer reports', async () => {
  const s = await setup(); s.ready(); const job = await s.jobs.start({});
  await s.jobs.cancel(job.job_id, USER);
  await s.jobs.update(job.job_id, 'renderer', { state: 'awaiting_retry', code: 'finalization_failed', fault: { error: 'ExportFailed', detail: 'export cancelled' } });
  expect(s.jobs.status(job.job_id)).toMatchObject({ phase: 'cancelling', can_retry: false });
  expect(s.jobs.status(job.job_id)?.state).not.toBe('awaiting_retry');
  await s.jobs.update(job.job_id, 'renderer', { state: 'failed', fault: { error: 'ExportFailed', detail: 'no active video sink' } });
  const status = s.jobs.status(job.job_id);
  expect(status?.state).toBe('cancelled');
  expect(status).not.toHaveProperty('error');
});

it('records the first canceller on the job, whoever cancels it again', async () => {
  const s = await setup(); s.ready(); const job = await s.jobs.start({});
  await s.jobs.cancel(job.job_id, { kind: 'agent', client: 'Claude' });
  expect(s.send).toHaveBeenCalledWith('export:status', expect.objectContaining({ job_id: job.job_id, phase: 'cancelling', cancelled_by: { kind: 'agent', client: 'Claude' } }));
  await s.jobs.cancel(job.job_id, USER);
  await s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
  expect(s.jobs.status(job.job_id)).toMatchObject({ state: 'cancelled', cancelled_by: { kind: 'agent', client: 'Claude' } });
});

it('releases a cancelled export only after its one native stop ends, even when the renderer settles first', async () => {
  const s = await setup(); s.ready(); const job = await s.jobs.start({});
  const order: string[] = [];
  let stop!: () => void;
  const stopped = new Promise<void>(resolve => { stop = () => { order.push('stopped'); resolve(); }; });
  s.native.mockImplementation(async (channel: string) => { if (channel === 'export_cancel') await stopped; return null; });
  s.send.mockImplementation((event: string, payload: { state?: string } | null) => { if (event === 'export:status' && payload?.state === 'cancelled') order.push('released'); });
  // Cleanup of the job's files is the first step after the native stop.
  const rm = vi.spyOn(fs, 'rm');
  try {
    const cancelling = s.jobs.cancel(job.job_id, USER);
    const settled = s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
    await vi.waitFor(() => expect(s.native.mock.calls.some(([c]) => c === 'export_cancel')).toBe(true));
    // The renderer has settled, but native has not stopped: the job keeps the lock.
    expect(rm).not.toHaveBeenCalled();
    expect(s.jobs.isActive()).toBe(true);
    expect(order).toEqual([]);
    stop(); await cancelling; await settled;
    expect(rm).toHaveBeenCalled();
    expect(order).toEqual(['stopped', 'released']);
    expect(s.jobs.isActive()).toBe(false);
    expect(s.native.mock.calls.filter(([c]) => c === 'export_cancel')).toHaveLength(1);
  } finally { rm.mockRestore(); }
});

it('retains files for finalization retry and removes overwrite approval for a new filename', async () => {
  const s = await setup(); s.ready(); const job = await s.jobs.start({ on_conflict: 'overwrite' }, false);
  await fs.writeFile(s.run().staging_path, 'encoded');
  await s.jobs.update(job.job_id, 'renderer', { state: 'awaiting_retry', code: 'finalization_failed', fault: { error: 'ExportFailed', detail: 'disk full' } });
  expect(s.jobs.status(job.job_id)?.can_retry).toBe(true);
  await expect(s.jobs.retry(job.job_id, '../other.mp4')).rejects.toThrow('basename');
  await s.jobs.retry(job.job_id, 'different.mp4');
  expect(await fs.readFile(s.run().staging_path, 'utf8')).toBe('encoded');
  await s.jobs.publish(job.job_id, 'renderer');
  expect(s.native.mock.calls.find(([c]) => c === 'export_publish_output')![1]).toMatchObject({ policy: 'fail', output: path.join(s.dir, 'output', 'different.mp4') });
  await s.jobs.update(job.job_id, 'renderer', { state: 'completed' });
});

it('reports completion when publication wins a cancellation race', async () => {
  const s = await setup(); s.ready(); const job = await s.jobs.start({});
  await s.jobs.publish(job.job_id, 'renderer'); await s.jobs.cancel(job.job_id, USER);
  await s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
  expect(s.jobs.status(job.job_id)?.state).toBe('completed');
});

it('times out waiting for initialization without retaining the edit lock', async () => {
  const s = await setup();
  vi.useFakeTimers();
  const job = await s.jobs.start({});
  expect(job.phase).toBe('waiting_for_renderer');
  await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS - 1);
  expect(s.jobs.isActive()).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(s.jobs.status(job.job_id)).toMatchObject({ state: 'failed', error: { code: 'renderer_unavailable', error: 'RendererUnavailable',
    options: expect.arrayContaining([{ action: 'new_request_id', tool: 'start_export' }]) } }));
  expect(s.jobs.isActive()).toBe(false);
});

// The renderer reports a fault with the words it had; main completes it from
// the text a lower layer left before writing the agent's record.
describe("a failed job's record", () => {
  let failed = '';
  async function failWith(fault: unknown) {
    const s = await setup(); s.ready(); const job = await s.jobs.start({});
    await s.jobs.update(job.job_id, 'renderer', { state: 'failed', fault });
    failed = job.job_id;
    return s.jobs.status(job.job_id)!.error!;
  }

  it('a refused admission carries the numbers its text holds, without the IPC wrapper', async () => {
    const error = await failWith({ error: 'ResourceBusy', reason: 'busy',
      detail: `native encoder start: Error invoking remote method 'backend:invoke': Error: resource-capacity-exceeded: {"availableMiB":372,"kind":"blocked","reason":"busy","requestedMiB":414,"revision":3,"workMiB":512}` });
    expect(error).toMatchObject({ code: 'export_failed', error: 'ResourceBusy', requested_mib: 414, available_mib: 372, retry_after_s: expect.any(Number) });
    expect(error.message).toContain('414 MiB');
    expect(error.detail).not.toMatch(/Error invoking remote method/);
  });

  it('a full disk under the temp folder is DiskFull there, and the agent is not told to move the output', async () => {
    const at = path.join(os.tmpdir(), 'weftcut-x', 'audio.m4a');
    const error = await failWith({ error: 'ExportFailed', detail: `audio mix: ENOSPC: no space left on device, write '${at}'` });
    expect(error).toMatchObject({ error: 'DiskFull', volume: 'temp', path: at });
    expect(error.options).not.toContainEqual(expect.objectContaining({ change: ['output_path'] }));
  });

  it('a payload that is not a fault is the export failing, kept to read', async () => {
    expect(await failWith('not a fault')).toMatchObject({ code: 'export_failed', error: 'ExportFailed' });
  });

  // A native failure reaches the record as its kind, as the runner's catch
  // site decodes it: the agent reads the encoder and the software retry
  // without parsing words, and the native words stay as the detail.
  it('a native hardware encoder failure names its encoder, offers software, and keeps the native words', async () => {
    const native = NATIVE.find(n => n.fault.error === 'EncoderFailed' && n.fault.encoder?.hardware)!;
    const fault = decodeExportFault(new Error(`Error invoking remote method 'backend:invoke': Error: ${native.message}`), {}, 'native encoder finish');
    const error = await failWith(fault);
    expect(error).toMatchObject({ code: 'export_failed', error: 'EncoderFailed', stage: 'stalled', frames_sent: 120,
      encoder: { engine: 'native', name: 'h264_nvenc', hardware: true }, width: 5120, height: 2880 });
    expect(error.message).toBe(faultMessage(fault, { job_id: failed }));
    expect(error.message).toContain('h264_nvenc (hardware)');
    // The rerun of this very job, on the CPU, in words and as the call.
    expect(error.message).toContain(`from_job_id ${failed} and settings.hw_accel software`);
    expect(error.options).toContainEqual({ action: 'call', tool: 'start_export', args: { from_job_id: failed, settings: { hw_accel: 'software' } } });
    expect(error.detail).toBe(`native encoder finish: ${(native.fault as { detail: string }).detail}`);
  });
});

describe('the folder check names its kind', () => {
  const refused = NATIVE.find(n => n.fault.error === 'DestinationRefused')!;
  async function refusing() {
    const s = await setup(); s.ready();
    s.native.mockImplementation(async (channel: string): Promise<unknown> => {
      if (channel === 'export_prepare_output') throw new Error(refused.message);
      return null;
    });
    return s;
  }

  it("an agent's start is refused as DestinationRefused naming the file, before a job exists", async () => {
    const s = await refusing();
    const e = await s.jobs.start({}).then(() => null, (error: unknown) => error as { code: string; message: string; data?: unknown });
    expect(exportRefusal(e!)).toMatchObject({ code: 'invalid_params', data: { error: 'DestinationRefused', reason: 'permission', path: path.join(s.dir, 'output', 'Project.mp4') } });
    expect(s.jobs.latest()).toBeNull();
  });

  it("the UI's job fails in view with the folder check's code and the kind", async () => {
    const s = await refusing();
    const job = await s.jobs.start({}, false);
    expect(job.state).toBe('failed');
    expect(job.error).toMatchObject({ code: 'output_unavailable', error: 'DestinationRefused', reason: 'permission', detail: (refused.fault as { detail: string }).detail });
  });
});

// A rerun of a finished job (ADR 0192 §2), the call behind "Retry with
// software encoding" and an agent's hardware `EncoderFailed` option.
describe('start_export { from_job_id }', () => {
  const HARDWARE = EXPORT_FAULT_FIXTURES.EncoderFailed[0]!;
  const published = (s: Awaited<ReturnType<typeof setup>>) => s.native.mock.calls.filter(([c]) => c === 'export_publish_output').at(-1)![1];

  it("reruns the job's settings, range, path and conflict policy under the override, reading no saved export settings", async () => {
    const s = await setup(); s.ready();
    const first = await s.jobs.start({ settings: { keyframeIntervalSec: 1, includeAudio: false }, output_path: path.join(s.dir, 'cut.mp4'),
      range: { startUs: 0, endUs: 500_000 }, on_conflict: 'overwrite' }, false);
    await s.jobs.update(first.job_id, 'renderer', { state: 'failed', fault: HARDWARE });
    const failed = s.jobs.status(first.job_id)!;
    s.handleInvoke.mockClear();
    const rerun = await s.jobs.start({ from_job_id: failed.job_id, settings: { hwAccel: 'software' } }, false);
    expect(rerun.job_id).not.toBe(failed.job_id);
    expect(rerun.settings).toEqual({ ...failed.settings, hwAccel: 'software' });
    expect(rerun.range).toEqual(failed.range);
    expect(rerun.output_path).toBe(failed.output_path);
    expect(s.handleInvoke, 'the rerun starts from the job, never from or into export.json').not.toHaveBeenCalled();
    await s.jobs.publish(rerun.job_id, 'renderer');
    expect(published(s)).toMatchObject({ output: failed.output_path, policy: 'overwrite' });
    await s.jobs.update(rerun.job_id, 'renderer', { state: 'completed' });
  });

  it("an agent's rerun takes a new request_id, and a UI job's overwrite reruns as fail, refusing the job's own output", async () => {
    const s = await setup(); s.ready();
    const ui = await s.jobs.start({ output_path: path.join(s.dir, 'cut.mp4'), on_conflict: 'overwrite' }, false);
    await s.jobs.publish(ui.job_id, 'renderer'); await s.jobs.update(ui.job_id, 'renderer', { state: 'completed' });
    await expect(s.jobs.start({ from_job_id: ui.job_id })).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringContaining('request_id') });
    await expect(s.jobs.start({ request_id: 'again', from_job_id: ui.job_id })).rejects.toMatchObject({ code: 'output_conflict' });
    const renamed = await s.jobs.start({ request_id: 'renamed', from_job_id: ui.job_id, on_conflict: 'rename' });
    expect(renamed.output_path).toBe(path.join(s.dir, 'cut.mp4'));
    await s.jobs.publish(renamed.job_id, 'renderer');
    expect(published(s)).toMatchObject({ policy: 'rename' });
    await s.jobs.update(renamed.job_id, 'renderer', { state: 'completed' });
  });

  it('refuses an unknown job, a running one, one that never resolved its plan and one of another project', async () => {
    const s = await setup(); s.ready();
    await expect(s.jobs.start({ request_id: 'a', from_job_id: 'no-such-job' })).rejects.toMatchObject({ code: 'job_not_found' });
    const running = await s.jobs.start({ request_id: 'running' });
    await expect(s.jobs.start({ request_id: 'b', from_job_id: running.job_id })).rejects.toMatchObject({ code: 'export_busy' });
    await s.jobs.cancel(running.job_id, USER); await s.jobs.update(running.job_id, 'renderer', { state: 'cancelled' });
    // A UI job refused at its plan (its file exists under `fail`) has no settings to rerun.
    const taken = path.join(s.dir, 'taken.mp4'); await fs.writeFile(taken, 'existing');
    const refused = await s.jobs.start({ output_path: taken, on_conflict: 'fail' }, false);
    expect(refused.state).toBe('failed');
    await expect(s.jobs.start({ request_id: 'c', from_job_id: refused.job_id })).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringContaining('nothing to rerun') });
    const other = await fs.mkdtemp(path.join(os.tmpdir(), 'weftcut-export-other-')); cleanup.push(other);
    s.open(other);
    await expect(s.jobs.start({ request_id: 'd', from_job_id: running.job_id })).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringContaining('another project') });
    expect(s.native.mock.calls.filter(([c]) => c === 'export_begin')).toHaveLength(1);
  });

  it('keeps the experimental 10-bit consent its job had; asking for 10-bit anew still needs it', async () => {
    const s = await setup(); s.ready();
    const eight = await s.jobs.start({ request_id: 'eight' });
    await s.jobs.update(eight.job_id, 'renderer', { state: 'failed', fault: HARDWARE });
    await expect(s.jobs.start({ request_id: 'ten-anew', from_job_id: eight.job_id, settings: { codec: 'hevc', bit_depth: 10 } }))
      .rejects.toMatchObject({ code: 'invalid_params', message: expect.stringContaining('10-bit') });
    const ten = await s.jobs.start({ request_id: 'ten', settings: { codec: 'hevc', bit_depth: 10 }, allow_experimental_10bit: true });
    await s.jobs.update(ten.job_id, 'renderer', { state: 'failed', fault: HARDWARE });
    const rerun = await s.jobs.start({ request_id: 'ten-again', from_job_id: ten.job_id, settings: { hw_accel: 'software' } });
    expect(rerun.settings).toMatchObject({ codec: 'hevc', bitDepth: 10, hwAccel: 'software' });
    await s.jobs.cancel(rerun.job_id, USER); await s.jobs.update(rerun.job_id, 'renderer', { state: 'cancelled' });
  });
});

it('the job names the encoder the renderer reports it runs', async () => {
  const s = await setup(); s.ready(); const job = await s.jobs.start({});
  await s.jobs.update(job.job_id, 'renderer', { encoder: { engine: 'native', name: 'hevc_nvenc', hardware: true, extra: 1 } });
  expect(s.jobs.status(job.job_id)!.encoder).toEqual({ engine: 'native', name: 'hevc_nvenc', hardware: true });
  // Anything else is not an encoder and changes nothing.
  await s.jobs.update(job.job_id, 'renderer', { encoder: { engine: 'gpu', name: 1 } });
  expect(s.jobs.status(job.job_id)!.encoder).toEqual({ engine: 'native', name: 'hevc_nvenc', hardware: true });
  await s.jobs.cancel(job.job_id, USER); await s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
});

it('refuses an agent request that cannot run before a job exists: strict conflict, wrong extension, missing folder (ME10)', async () => {
  const s = await setup(); const output = path.join(s.dir, 'exists.mp4'); await fs.writeFile(output, 'original');
  await expect(s.jobs.start({ output_path: output, on_conflict: 'fail', settings: { include_audio: false } })).rejects.toMatchObject({ code: 'output_conflict' });
  expect(await fs.readFile(output, 'utf8')).toBe('original');
  await expect(s.jobs.start({ output_path: path.join(s.dir, 'cut.txt') })).rejects.toMatchObject({ code: 'invalid_params' });
  await expect(s.jobs.start({ output_path: path.join(s.dir, 'no-such-folder', 'cut.mp4') })).rejects.toMatchObject({ code: 'output_parent_missing' });
  await expect(s.jobs.start({ output_path: 'relative/cut.mp4' })).rejects.toMatchObject({ code: 'invalid_params' });
  expect(s.native.mock.calls.some(([c]) => c === 'export_begin' || c === 'export_prepare_output')).toBe(false);
  expect(s.jobs.latest()).toBeNull();
});

it('refuses an output_path inside the install folder before a job exists, naming the folder', async () => {
  const install = await fs.mkdtemp(path.join(os.tmpdir(), 'weftcut-install-')); cleanup.push(install);
  const s = await setup(undefined, install);
  await expect(s.jobs.start({ output_path: path.join(install, 'cut.mp4') })).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringContaining(install) });
  expect(s.native.mock.calls.some(([c]) => c === 'export_begin' || c === 'export_prepare_output')).toBe(false);
  expect(s.jobs.latest()).toBeNull();
});

it('refuses, before a job exists, while a layer uses a Motif that cannot render, naming it', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'weftcut-export-motif-')); cleanup.push(dir);
  const project = blankProject(() => crypto.randomUUID(), 'Project');
  rootComposition(project).duration_us = 1_000_000;
  rootComposition(project).tracks[0]!.layers.push({ id: crypto.randomUUID(), label: null, t_start_us: 0, t_end_us: 1_000_000, enabled: true, locked: false,
    metadata: {}, params: motifLayerParams('gone', {}, [64, 64]), effects: [] } as never);
  const unavailable: UnavailableMotif[] = [
    { motif_id: 'gone', status: 'missing', diagnostic: 'Motifs/gone/ is missing' },
    { motif_id: 'spare', status: 'invalid', diagnostic: 'index.html is missing' },
  ];
  let held = unavailable;
  const host = { actor: { snapshot: () => project }, openedProject: () => ({ dir }), handleInvoke: async () => null, unavailableMotifs: () => held } as unknown as TsActorHost;
  const native = vi.fn(async (_channel: string, _args: Record<string, unknown>): Promise<unknown> => null);
  const jobs = new ExportJobs({ host: () => host, send: vi.fn(), native, readyTimeoutMs: 40 });
  const refused = jobs.start({ settings: { include_audio: false } });
  await expect(refused).rejects.toMatchObject({ code: 'motif_unavailable', data: { error: 'MotifUnavailable', motif_ids: ['gone'],
    options: expect.arrayContaining([{ action: 'new_request_id', tool: 'start_export' }]) } });
  await expect(refused).rejects.toThrow(/Motif 'gone' is missing/);
  expect(native.mock.calls.some(([c]) => c === 'export_begin')).toBe(false);
  // An untrusted Motif is refused the same way, named as untrusted.
  held = [{ motif_id: 'gone', status: 'untrusted', diagnostic: 'not trusted on this machine', revision: 'a'.repeat(64) }];
  const untrusted = jobs.start({ settings: { include_audio: false } });
  await expect(untrusted).rejects.toMatchObject({ code: 'motif_unavailable', data: { error: 'MotifUnavailable', motif_ids: ['gone'] } });
  await expect(untrusted).rejects.toThrow(/Motif 'gone' is untrusted \(not trusted on this machine\).*ask the user to trust the project \(File > Trust this project\)/);
  expect(native.mock.calls.some(([c]) => c === 'export_begin')).toBe(false);
  // A UI export is a job, and the refusal is that job's failure: its record
  // keeps the refused Motifs, which is what the export panel names them from.
  held = unavailable;
  const failed = await jobs.start({ settings: { includeAudio: false } }, false);
  expect(failed).toMatchObject({ state: 'failed', error: { code: 'motif_unavailable', motifs: [{ motif_id: 'gone', status: 'missing' }] } });
  // A Motif no layer uses does not stop an export.
  held = unavailable.slice(1);
  await expect(jobs.start({ settings: { include_audio: false } })).resolves.toMatchObject({ state: expect.any(String) });
});

it('refuses only for a Motif the export draws: outside its range, on a disabled layer or in an unplaced Group it does not count', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'weftcut-export-scope-')); cleanup.push(dir);
  const idGen = seededGen();
  const motifLayer = (motifId: string, start: number, end: number, enabled = true) => ({ id: idGen(), label: null, t_start_us: start, t_end_us: end,
    enabled, locked: false, metadata: {}, params: motifLayerParams(motifId, {}, [64, 64]), effects: [] }) as never;
  // A Group placed at [0, 1 s) holding Motif 'nested'; a second Group placed
  // nowhere, holding 'unplaced'.
  const { p: project, groupId } = withGroup(blankProject(idGen, 'Project'), idGen);
  project.compositions[groupId]!.tracks[0]!.layers.push(motifLayer('nested', 0, 500_000));
  const { p: spare, groupId: spareId } = withGroup(blankProject(idGen, 'Spare'), idGen);
  project.compositions[spareId] = spare.compositions[spareId]!;
  project.compositions[spareId]!.tracks[0]!.layers.push(motifLayer('unplaced', 0, 500_000));
  const r = rootComposition(project);
  r.duration_us = 3_000_000; backdrop(project);
  r.tracks[0]!.layers.push(motifLayer('late', 2_000_000, 3_000_000), motifLayer('off', 0, 1_000_000, false));

  expect([...exportedMotifIds(project, { startUs: 0, endUs: 1_000_000 })]).toEqual(['nested']);
  expect([...exportedMotifIds(project, { startUs: 0, endUs: 3_000_000 })].sort()).toEqual(['late', 'nested']);

  const unavailable: UnavailableMotif[] = ['nested', 'unplaced', 'late', 'off'].map(motif_id => ({ motif_id, status: 'missing', diagnostic: `Motifs/${motif_id}/ is missing` }));
  const host = { actor: { snapshot: () => project }, openedProject: () => ({ dir }), handleInvoke: async () => null, unavailableMotifs: () => unavailable } as unknown as TsActorHost;
  const jobs = new ExportJobs({ host: () => host, send: vi.fn(), native: vi.fn(async () => null), readyTimeoutMs: 40 });
  await expect(jobs.start({ settings: { include_audio: false }, range: { t_start_us: 0, t_end_us: 1_000_000 } }))
    .rejects.toMatchObject({ code: 'motif_unavailable', data: { motif_ids: ['nested'] } });
  await expect(jobs.start({ settings: { include_audio: false }, range: { t_start_us: 1_000_000, t_end_us: 2_000_000 } }))
    .resolves.toMatchObject({ state: expect.any(String) });
});

it('reads a Group through its window, and an export without video draws no Motif', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'weftcut-export-group-')); cleanup.push(dir);
  const idGen = seededGen();
  // A 3 s Group whose only Motif, missing, plays from 2 s to 3 s.
  const { p: project, refLayerId } = withGroup(blankProject(idGen, 'Project'), idGen, (g) => {
    g.tracks[0]!.layers.push({ id: idGen(), label: null, t_start_us: 2_000_000, t_end_us: 3_000_000, enabled: true, locked: false,
      metadata: {}, params: motifLayerParams('late', {}, [64, 64]), effects: [] } as never);
  });
  rootComposition(project).duration_us = 3_000_000; backdrop(project);
  expect([...exportedMotifIds(project, { startUs: 0, endUs: 1_000_000 })]).toEqual([]);
  expect([...exportedMotifIds(project, { startUs: 2_000_000, endUs: 3_000_000 })]).toEqual(['late']);

  const unavailable: UnavailableMotif[] = [{ motif_id: 'late', status: 'missing', diagnostic: 'Motifs/late/ is missing' }];
  const host = { actor: { snapshot: () => project }, openedProject: () => ({ dir }), handleInvoke: async () => null, unavailableMotifs: () => unavailable } as unknown as TsActorHost;
  const jobs = () => new ExportJobs({ host: () => host, send: vi.fn(), native: vi.fn(async () => null), readyTimeoutMs: 40 });
  await expect(jobs().start({ settings: { include_audio: false }, range: { t_start_us: 0, t_end_us: 1_000_000 } }))
    .resolves.toMatchObject({ state: expect.any(String) });
  await expect(jobs().start({ settings: { include_video: false } })).resolves.toMatchObject({ state: expect.any(String) });
  await expect(jobs().start({ settings: { include_audio: false } })).rejects.toMatchObject({ code: 'motif_unavailable' });

  // The same Group placed for its last second only, at the start of the root.
  const ref = rootComposition(project).tracks.flatMap(t => t.layers).find(l => l.id === refLayerId)!;
  Object.assign(ref, { t_start_us: 0, t_end_us: 1_000_000 });
  Object.assign(ref.params, { src_in_us: 2_000_000, src_out_us: 3_000_000 });
  expect([...exportedMotifIds(project, { startUs: 0, endUs: 1_000_000 })]).toEqual(['late']);
  expect([...exportedMotifIds(project, { startUs: 1_000_000, endUs: 3_000_000 })]).toEqual([]);
});

/** A project over an in-memory disk whose pool files are read by the app's own
 *  rule (`createPoolFiles`): a file that is gone is missing, one whose bytes
 *  differ from the item's hash is changed. */
async function mediaWorld() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'weftcut-export-media-')); cleanup.push(dir);
  const idGen = seededGen();
  const disk = memDisk();
  const project = blankProject(idGen, 'Project');
  rootComposition(project).duration_us = 3_000_000; const ground = backdrop(project);
  const add = (kind: MediaItem['kind'], name: string, bytes: string | null, withAudio = false): MediaItem => {
    const at = `/home/u/Project/Media/${name}`;
    if (bytes !== null) disk.put(at, bytes, 50);
    const item = { ...mediaItemTemplate(idGen(), kind, 3_000_000, withAudio), path_abs: at, file_hash_blake3: `h:${bytes ?? 'gone'}`, file_size: bytes?.length ?? 4, file_mtime: 50 };
    project.media_pool[item.id] = item;
    return item;
  };
  const place = (params: LayerParams, start: number, end: number, track = 0) => {
    const layer = { id: idGen(), label: null, t_start_us: start, t_end_us: end, enabled: true, locked: false, metadata: {}, params, effects: [] } as Layer;
    rootComposition(project).tracks[track]!.layers.push(layer);
    return layer;
  };
  const poolFiles = createPoolFiles({ ...disk.poolFs, hash: async (p) => `h:${disk.read(p)}`, confirmed: () => {}, changed: () => {} });
  const native = vi.fn(async (_channel: string, _args: Record<string, unknown>): Promise<unknown> => null);
  let motifs: UnavailableMotif[] = [];
  const host = { actor: { snapshot: () => project }, openedProject: () => ({ dir }), handleInvoke: async () => null, poolFiles, unavailableMotifs: () => motifs } as unknown as TsActorHost;
  const jobs = () => new ExportJobs({ host: () => host, send: vi.fn(), native, readyTimeoutMs: READY_TIMEOUT_MS });
  return { dir, project, ground, disk, add, place, native, jobs, unavailable: (m: UnavailableMotif[]) => { motifs = m; } };
}

it('refuses, before a job exists, while the export reads a media file that is missing or no longer holds its bytes, naming each', async () => {
  const w = await mediaWorld();
  const video = w.add('Video', 'interview.mov', null);
  const still = w.add('Image', 'logo.png', 'logo');
  const clip = w.place(videoClipParams(video.id, 0, 1_000_000), 0, 1_000_000, 0);
  const logo = w.place(imageOverlayParams(still.id), 0, 1_000_000, 1);
  const lost = w.add('Image', 'title.png', null);
  const title = w.place(imageOverlayParams(lost.id), 1_000_000, 2_000_000, 0);
  // Same size, a new mtime and other bytes: only reading them tells.
  w.disk.put(still.path_abs, 'LOGO', 60);
  const jobs = w.jobs();
  const refused = jobs.start({ settings: { include_audio: false } });
  const used = [clip.id, title.id, logo.id];
  await expect(refused).rejects.toMatchObject({ data: {
    error: 'MediaUnavailable',
    media: expect.arrayContaining([
      { media_id: video.id, label: 'interview.mov', path: video.path_abs, state: 'missing' },
      { media_id: lost.id, label: 'title.png', path: lost.path_abs, state: 'missing' },
      { media_id: still.id, label: 'logo.png', path: still.path_abs, state: 'changed' },
    ]),
    layer_ids: expect.arrayContaining(used),
    options: expect.arrayContaining([{ action: 'call', tool: 'update_layer_params', change: ['patch'], layer_ids: expect.arrayContaining(used) }]),
  } });
  const error = await refused.then(() => null, (e: unknown) => e as { code: string; message: string; data?: unknown });
  expect(exportRefusal(error!)).toMatchObject({ code: 'invalid_request', data: { error: 'MediaUnavailable' } });
  expect(w.native.mock.calls.some(([c]) => c === 'export_begin')).toBe(false);
  expect(jobs.latest()).toBeNull();
  // A UI export is a job, and the refusal is that job's failure, with its kind.
  const failed = await jobs.start({ settings: { includeAudio: false } }, false);
  expect(failed).toMatchObject({ state: 'failed', error: { error: 'MediaUnavailable', layer_ids: expect.arrayContaining(used) } });
});

it('refuses only for media the export reads: in range, in a stream it writes, and heard by the mix', async () => {
  const w = await mediaWorld();
  const late = w.add('Video', 'late.mov', null, true);
  const music = w.add('Audio', 'music.wav', null);
  const voice = w.add('Audio', 'voice.wav', 'voice');
  w.place(videoClipParams(late.id, 0, 1_000_000), 2_000_000, 3_000_000, 0);
  const bed = w.place({ ...audioParams(music.id, 0, 1_000_000), role: 'music' }, 0, 1_000_000, 1);
  w.place({ ...audioParams(voice.id, 0, 1_000_000), role: 'dialogue' }, 1_000_000, 2_000_000, 1);
  const early = { range: { t_start_us: 0, t_end_us: 2_000_000 } };
  // The missing video plays after the range; the missing music is heard.
  await expect(w.jobs().start({ ...early, settings: { include_video: false } })).rejects.toMatchObject({ data: { error: 'MediaUnavailable', media: [{ media_id: music.id }], layer_ids: [bed.id] } });
  const musicTrack = rootComposition(w.project).tracks[1]!;
  musicTrack.muted = true;
  await expect(w.jobs().start({ ...early, settings: { include_video: false } })).resolves.toMatchObject({ state: expect.any(String) });
  musicTrack.muted = false;
  // A muted role is silent, and so is every role but the soloed one.
  w.project.audio_roles.music = { gain_db: 0, muted: true, solo: false };
  await expect(w.jobs().start({ ...early, settings: { include_video: false } })).resolves.toMatchObject({ state: expect.any(String) });
  w.project.audio_roles = { dialogue: { gain_db: 0, muted: false, solo: true } };
  await expect(w.jobs().start({ ...early, settings: { include_video: false } })).resolves.toMatchObject({ state: expect.any(String) });
  w.project.audio_roles = {};
  (bed.params as AudioParams).mute = true;
  await expect(w.jobs().start({ ...early, settings: { include_video: false } })).resolves.toMatchObject({ state: expect.any(String) });
  // The whole timeline draws the missing video; an audio-only export does not.
  await expect(w.jobs().start({ settings: { include_audio: false } })).rejects.toMatchObject({ data: { error: 'MediaUnavailable', media: [{ media_id: late.id }] } });
  await expect(w.jobs().start({ settings: { include_video: false } })).resolves.toMatchObject({ state: expect.any(String) });
});

// The start gate (ADR 0192 §3): the request refuses alone, then every cheap
// fault of the content and the destination is refused together.
describe('the start gate', () => {
  afterEach(() => resetDerivativeJobs());
  const full = NATIVE.find(n => n.fault.error === 'DiskFull')!;
  type Refusal = { code: string; message: string; data?: unknown };
  const refusal = (p: Promise<unknown>) => p.then(() => { throw new Error('the start was not refused'); }, (e: unknown) => e as Refusal);
  const staged = async (dir: string) => (await fs.readdir(dir)).filter(f => f.startsWith('.weftcut-') || f.startsWith('.staged'));

  /** Only audio on the timeline, read by a video export with audio: nothing
   *  is drawn, one heard file is missing, and the destination's disk is
   *  full. */
  async function everythingWrong() {
    const w = await mediaWorld();
    w.ground.enabled = false;
    const music = w.add('Audio', 'music.wav', null);
    const bed = w.place(audioParams(music.id, 0, 1_000_000), 0, 1_000_000, 1);
    w.native.mockImplementation(async (channel: string) => {
      if (channel === 'export_prepare_output') throw new Error(full.message);
      return null;
    });
    return { ...w, music, bed };
  }

  it('refuses every cheap fault together, in the gate\'s order, before a job exists', async () => {
    const w = await everythingWrong();
    const e = await refusal(w.jobs().start({}));
    const kinds = ['NoMaterial', 'MediaUnavailable', 'DiskFull'];
    expect(e.data).toMatchObject({ error: 'NoMaterial', stream: 'video', faults: kinds.map(error => ({ error })) });
    const faults = faultsOf(e.data);
    expect(faults[1]).toMatchObject({ media: [{ media_id: w.music.id, state: 'missing' }], layer_ids: [w.bed.id] });
    // Each fault is said in the one message, with its own options.
    for (const f of faults) expect(e.message).toContain(faultMessage(f));
    const mcp = exportRefusal(e);
    // A missing file is fixed by no argument, so neither is the call.
    expect(mcp).toMatchObject({ code: 'invalid_request', data: { error: 'NoMaterial', faults: kinds.map(error => ({ error, options: expect.arrayContaining([{ action: 'new_request_id', tool: 'start_export' }]) })) } });
    expect(w.jobs().latest()).toBeNull();
    expect(w.native.mock.calls.some(([c]) => c === 'export_begin')).toBe(false);
  });

  it('a refused start makes no folder and leaves no staging file', async () => {
    const w = await everythingWrong();
    // The folder passes its check, which leaves its staging file as
    // publication's `prepare` does; the content still refuses the start.
    const checked: string[] = [];
    w.native.mockImplementation(async (channel: string, args: Record<string, unknown>) => {
      if (channel !== 'export_prepare_output') return null;
      checked.push(path.dirname(String(args.output)));
      const at = path.join(path.dirname(String(args.output)), `.weftcut-export-${checked.length}.mp4`);
      await fs.writeFile(at, '');
      return at;
    });
    // The default output/ is still to be made: it is checked through the
    // project folder above it, and not made.
    await refusal(w.jobs().start({}));
    expect(checked).toEqual([w.dir]);
    await expect(fs.stat(path.join(w.dir, 'output'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await staged(w.dir)).toEqual([]);
    // A UI path's missing folders are not made either.
    await w.jobs().start({ output_path: path.join(w.dir, 'a', 'b', 'cut.mp4') }, false);
    await expect(fs.stat(path.join(w.dir, 'a'))).rejects.toMatchObject({ code: 'ENOENT' });
    // A folder that exists keeps no staging file from a refused start.
    await refusal(w.jobs().start({ output_path: path.join(w.dir, 'cut.mp4') }));
    expect(await staged(w.dir)).toEqual([]);
  });

  it('a folder made once the gate passed is removed again when its own check then fails', async () => {
    const s = await setup(); s.ready();
    s.native.mockImplementation(async (channel: string, args: Record<string, unknown>) => {
      if (channel !== 'export_prepare_output') return null;
      if (path.dirname(String(args.output)) !== s.dir) throw new Error('cannot write an export into the new folder');
      const at = path.join(s.dir, '.weftcut-export-probe.mp4');
      await fs.writeFile(at, '');
      return at;
    });
    const job = await s.jobs.start({ output_path: path.join(s.dir, 'a', 'b', 'cut.mp4'), settings: { includeAudio: false } }, false);
    expect(job).toMatchObject({ state: 'failed', error: { code: 'output_unavailable' } });
    await expect(fs.stat(path.join(s.dir, 'a'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await staged(s.dir)).toEqual([]);
  });

  it('the UI\'s start passes the same gate: its job fails in view with every fault', async () => {
    const w = await everythingWrong();
    const agent = faultsOf((await refusal(w.jobs().start({}))).data);
    const job = await w.jobs().start({}, false);
    expect(job.state).toBe('failed');
    expect(faultsOf(job.error)).toEqual(agent);
    expect(jobFaults(job.error)).toEqual(agent);
    expect(job.error).toMatchObject({ error: 'NoMaterial', message: faultsMessage(agent, { job_id: job.job_id }) });
    expect(w.native.mock.calls.some(([c]) => c === 'export_begin')).toBe(false);
  });

  it('a request error refuses alone and first, before any fault is looked for', async () => {
    const w = await everythingWrong();
    const taken = path.join(w.dir, 'taken.mp4');
    await fs.writeFile(taken, 'mine');
    await expect(w.jobs().start({ output_path: path.join(w.dir, 'cut.mov') })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(w.jobs().start({ output_path: taken, on_conflict: 'fail' })).rejects.toMatchObject({ code: 'output_conflict' });
    await expect(w.jobs().start({ output_path: path.join(w.dir, 'missing', 'cut.mp4') })).rejects.toMatchObject({ code: 'output_parent_missing' });
    expect(w.native).not.toHaveBeenCalled();
  });

  it('a Motif that cannot render, a missing image and a folder the app may not write are refused together', async () => {
    const w = await mediaWorld();
    const refused = NATIVE.find(n => n.fault.error === 'DestinationRefused')!;
    w.native.mockImplementation(async (channel: string) => { if (channel === 'export_prepare_output') throw new Error(refused.message); return null; });
    const lost = w.add('Image', 'logo.png', null);
    w.place(imageOverlayParams(lost.id), 0, 1_000_000, 0);
    w.place(motifLayerParams('gone', {}, [64, 64]), 1_000_000, 2_000_000, 0);
    w.unavailable([{ motif_id: 'gone', status: 'untrusted', diagnostic: 'not trusted on this machine', revision: 'a'.repeat(64) }]);
    const output = path.join(w.dir, 'output', 'Project.mp4');
    const e = await refusal(w.jobs().start({ settings: { include_audio: false } }));
    expect(faultsOf(e.data).map(f => f.error)).toEqual(['MotifUnavailable', 'MediaUnavailable', 'DestinationRefused']);
    // The default output/ is checked through the folder above it; the
    // refusal still names the user's file.
    expect(faultsOf(e.data)[2]).toMatchObject({ path: output, reason: 'permission' });
  });

  it('one fault refuses as it always has, without a list', async () => {
    const w = await everythingWrong();
    w.ground.enabled = true;
    w.native.mockImplementation(async () => null);
    const e = await refusal(w.jobs().start({}));
    expect(e.data).toMatchObject({ error: 'MediaUnavailable' });
    expect(e.data).not.toHaveProperty('faults');
    expect(exportRefusal(e)).toEqual({ code: 'invalid_request', message: faultMessage(faultsOf(e.data)[0]!), data: e.data });
  });

  // The running export enqueues a failed conform again, and the retry can
  // pass; a start refused for it would block an export that could finish.
  it('a heard item whose conform failed does not refuse the start', async () => {
    const w = await mediaWorld();
    const voice = w.add('Audio', 'voice.wav', 'voice');
    w.place(audioParams(voice.id, 0, 1_000_000), 0, 1_000_000, 1);
    recordDerivativeJob('media:job_error', { media_id: voice.id, kind: 'conform', error: 'unreadable' });
    await expect(w.jobs().start({})).resolves.toMatchObject({ state: expect.any(String) });
    expect(w.native.mock.calls.some(([c]) => c === 'export_begin')).toBe(true);
  });
});

describe('drawsAnything: whether a video export draws anything', () => {
  const at = (kind: LayerParams['kind'], start = 0, end = 1_000_000, enabled = true) =>
    ({ id: crypto.randomUUID(), label: null, t_start_us: start, t_end_us: end, enabled, locked: false, metadata: {}, params: { kind } as LayerParams, effects: [] }) as unknown as Layer;
  const range = { startUs: 0, endUs: 1_000_000 };

  it('any leaf but an Audio layer is drawn', () => {
    for (const kind of ['VideoClip', 'ImageOverlay', 'Text', 'Color', 'Motif'] as const) {
      const p = blankProject(seededGen(), 'P');
      rootComposition(p).tracks[0]!.layers.push(at(kind));
      expect(drawsAnything(p, range), kind).toBe(true);
    }
    const p = blankProject(seededGen(), 'P');
    rootComposition(p).tracks[0]!.layers.push(at('Audio'));
    expect(drawsAnything(p, range)).toBe(false);
  });

  it('a disabled track or layer, or a layer outside the half-open range, draws nothing', () => {
    const p = blankProject(seededGen(), 'P');
    const [off, on] = rootComposition(p).tracks;
    off!.enabled = false;
    off!.layers.push(at('Color'));
    on!.layers.push(at('Color', 0, 1_000_000, false), at('Color', 1_000_000, 2_000_000));
    expect(drawsAnything(p, range)).toBe(false);
    expect(drawsAnything(p, { startUs: 0, endUs: 1_000_001 })).toBe(true);
  });

  it('a Group draws what is inside it, through its window', () => {
    const idGen = seededGen();
    const { p, groupId, refLayerId } = withGroup(blankProject(idGen, 'P'), idGen);
    expect(drawsAnything(p, range)).toBe(false);
    p.compositions[groupId]!.tracks[0]!.layers.push(at('Audio'));
    expect(drawsAnything(p, range)).toBe(false);
    p.compositions[groupId]!.tracks[0]!.layers.push(at('Color', 2_000_000, 3_000_000));
    // The Group shows [0, 1 s) of its composition, which holds nothing drawn.
    const ref = rootComposition(p).tracks.flatMap(t => t.layers).find(l => l.id === refLayerId)!;
    Object.assign(ref, { t_start_us: 0, t_end_us: 1_000_000 });
    Object.assign(ref.params, { src_in_us: 0, src_out_us: 1_000_000 });
    expect(drawsAnything(p, range)).toBe(false);
    Object.assign(ref.params, { src_in_us: 2_000_000, src_out_us: 3_000_000 });
    expect(drawsAnything(p, range)).toBe(true);
  });
});


it('the UI\'s strict conflict still fails in view, and the latest job outlives its end (ME11)', async () => {
  const s = await setup(); const output = path.join(s.dir, 'exists.mp4'); await fs.writeFile(output, 'original');
  const job = await s.jobs.start({ output_path: output, on_conflict: 'fail', settings: { includeAudio: false } }, false);
  expect(job).toMatchObject({ state: 'failed', error: { code: 'output_conflict' }, can_retry: false, can_cancel: false }); expect(await fs.readFile(output, 'utf8')).toBe('original');
  expect(s.native.mock.calls.some(([c]) => c === 'export_begin')).toBe(false);
  expect(s.jobs.status()).toBeNull();
  expect(s.jobs.latest()).toMatchObject({ job_id: job.job_id, state: 'failed' });
});

it('does not accept a completion acknowledgement without publication', async () => {
  const s = await setup(); s.ready(); const job = await s.jobs.start({});
  await expect(s.jobs.update(job.job_id, 'renderer', { state: 'completed' })).rejects.toMatchObject({ code: 'invalid_state' });
  await s.jobs.rendererGone(); expect(s.jobs.status(job.job_id)?.state).toBe('failed');
});

it('sanitizes portable default filenames', () => {
  expect(exportBasename('CON')).toBe('weftcut-export');
  expect(exportBasename('clip/one:two. ')).toBe('clip_one_two');
});

// Publication fails on a name the file system cannot hold only after the
// whole render; both entry points refuse it before rendering instead.
it('refuses a file name longer than a file system holds before rendering, from either entry point', async () => {
  const s = await setup(); s.ready();
  const long = path.join(s.dir, `${'a'.repeat(300)}.mp4`);
  await expect(s.jobs.start({ output_path: long })).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringMatching(/file name/) });
  expect(s.jobs.latest()).toBeNull();
  const ui = await s.jobs.start({ output_path: long, settings: { includeAudio: false } }, false);
  expect(ui).toMatchObject({ state: 'failed', error: { code: 'invalid_params', error: 'ExportFailed', detail: expect.stringMatching(/file name/) } });
  expect(s.native.mock.calls.some(([c]) => c === 'export_prepare_output' || c === 'export_begin')).toBe(false);
  expect(s.send.mock.calls.some(([event]) => event === 'export:run')).toBe(false);
});

// A rename publishes `name (N).ext`, so under it the name keeps room for the number.
it('refuses, under rename only, a name with no room left for the number a rename adds', async () => {
  const s = await setup(); s.ready();
  const name = `${'a'.repeat(250)}.mp4`;
  await expect(s.jobs.start({ output_path: path.join(s.dir, name) })).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringMatching(/rename/) });
  const job = await s.jobs.start({ output_path: path.join(s.dir, name), on_conflict: 'fail' });
  expect(job.state).toBe('preparing');
  await s.jobs.cancel(job.job_id, USER); await s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
});

it('counts a name as each platform\'s file systems do: UTF-16 units on Windows, UTF-8 bytes elsewhere', () => {
  const name = `${'视'.repeat(100)}.mp4`;
  expect(exportNameIssue(name, 'fail', 'win32')).toBeNull();
  expect(exportNameIssue(name, 'fail', 'linux')).toMatch(/304 bytes/);
});

it('a long project name still makes a default file name that publishes, renamed or not', async () => {
  for (const projectName of ['视'.repeat(200), '🎬'.repeat(200), 'a'.repeat(300)]) {
    const stem = exportBasename(projectName);
    for (const platform of ['linux', 'win32'] as const) expect(exportNameIssue(`${stem}.mp4`, 'rename', platform), projectName).toBeNull();
    expect(projectName.startsWith(stem), 'whole characters are kept').toBe(true);
  }
  const s = await setup(); s.ready(); s.project.metadata.name = '视'.repeat(200);
  const job = await s.jobs.start({});
  expect(job.state).toBe('preparing');
  await s.jobs.cancel(job.job_id, USER); await s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
});

it('refuses a retry filename too long to publish, saying why', async () => {
  const s = await setup(); s.ready(); const job = await s.jobs.start({}, false);
  await s.jobs.update(job.job_id, 'renderer', { state: 'awaiting_retry', code: 'finalization_failed', fault: { error: 'ExportFailed', detail: 'File name too long' } });
  await expect(s.jobs.retry(job.job_id, `${'a'.repeat(300)}.mp4`)).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringMatching(/file name/) });
  expect(s.jobs.status(job.job_id)?.state).toBe('awaiting_retry');
  await s.jobs.cancel(job.job_id, USER); await s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
});

// The folder check (publication's probe) runs before an agent's job exists:
// the refusal is the call's answer, and a refused request id is no recorded
// intent, so the same id runs once the folder is fixed.
it('refuses an agent export into a folder publication cannot use before a job exists; the same request_id then runs', async () => {
  const s = await setup(); s.ready();
  const refusal = 'cannot write an export into /home/u/Videos: Permission denied (os error 13); choose another folder';
  s.native.mockImplementationOnce(async (channel: string) => { if (channel === 'export_prepare_output') throw new Error(refusal); return null; });
  const request = { request_id: 'r1', output_path: path.join(s.dir, 'cut.mp4') };
  const error = await s.jobs.start(request).then(() => null, (e: { code: string; message: string; data?: unknown }) => e);
  expect(error).toMatchObject({ code: 'output_unavailable', message: refusal });
  expect(exportRefusal(error!)).toMatchObject({ code: 'invalid_params', message: refusal, data: { error: 'OutputUnavailable' } });
  expect(s.jobs.latest()).toBeNull();
  expect(s.native.mock.calls.some(([c]) => c === 'export_begin')).toBe(false);
  const job = await s.jobs.start(request);
  expect(job.state).toBe('preparing');
  await s.jobs.cancel(job.job_id, USER); await s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
});

it('an agent request refused after its folder check leaves no staging file behind', async () => {
  const s = await setup(); s.ready();
  let n = 0;
  s.native.mockImplementation(async (channel: string) => {
    if (channel === 'export_prepare_output') { const p = path.join(s.dir, `.staged-${n++}.mp4`); await fs.writeFile(p, ''); return p; }
    return null;
  });
  const results = await Promise.allSettled([s.jobs.start({ request_id: 'one' }), s.jobs.start({ request_id: 'two' })]);
  expect(results.filter(r => r.status === 'rejected')).toEqual([expect.objectContaining({ reason: expect.objectContaining({ code: 'export_busy' }) })]);
  const staged = (await fs.readdir(s.dir)).filter(f => f.startsWith('.staged-'));
  expect(staged).toEqual([path.basename(s.run().staging_path)]);
  const job = s.jobs.status()!;
  await s.jobs.cancel(job.job_id, USER); await s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
});

// The UI's job is reserved first and fails in view, naming its file.
it('a folder publication cannot use fails the UI\'s job in view, before rendering', async () => {
  const s = await setup(); s.ready();
  const refusal = 'cannot write an export into /home/u/Videos: Permission denied (os error 13); choose another folder';
  s.native.mockImplementationOnce(async (channel: string) => { if (channel === 'export_prepare_output') throw new Error(refusal); return null; });
  const output = path.join(s.dir, 'cut.mp4');
  const job = await s.jobs.start({ output_path: output, settings: { includeAudio: false } }, false);
  expect(job).toMatchObject({ state: 'failed', output_path: output, error: { code: 'output_unavailable', error: 'ExportFailed', detail: refusal } });
  expect(s.send.mock.calls.some(([event]) => event === 'export:run')).toBe(false);
});

it('allows a previously busy request id to be admitted after the active job drains', async () => {
  const s = await setup(); s.ready(); const first = await s.jobs.start({});
  await expect(s.jobs.start({ request_id: 'later' })).rejects.toMatchObject({ code: 'export_busy' });
  await s.jobs.rendererGone(); s.ready();
  const next = await s.jobs.start({ request_id: 'later' });
  expect(next.job_id).not.toBe(first.job_id); expect(next.state).toBe('preparing');
  await s.jobs.rendererGone();
});

it('rejects internal camelCase at the MCP boundary and reports the default path without creating it', async () => {
  const s = await setup();
  await expect(s.jobs.start({ settings: { includeAudio: false } })).rejects.toThrow('snake_case');
  expect(await s.jobs.options()).toMatchObject({ default_output_path: path.join(s.dir, 'output', 'Project.mp4') });
  await expect(fs.stat(path.join(s.dir, 'output'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('cleans encoded streams owned by a crashed renderer before releasing admission', async () => {
  const s = await setup(); s.ready(); const job = await s.jobs.start({});
  const { encoded_video_path, encoded_audio_path } = s.run();
  await fs.writeFile(encoded_video_path, 'partial video'); await fs.writeFile(encoded_audio_path, 'partial audio');
  await s.jobs.rendererGone();
  expect(s.jobs.status(job.job_id)).toMatchObject({ state: 'failed', error: { code: 'renderer_unavailable' } });
  await expect(fs.stat(encoded_video_path)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.stat(encoded_audio_path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(s.jobs.isActive()).toBe(false);
});

it('removes the staging file publication leaves behind, and a failed job\'s staging file', async () => {
  const s = await setup(); s.ready();
  const fallback = s.native.getMockImplementation()!;
  // Native publication hard-links the staging file to the output and leaves the
  // staging name for finish to remove (`native/src/export/publication.rs`).
  s.native.mockImplementation(async (channel: string, args: Record<string, unknown>) => {
    if (channel !== 'export_publish_output') return fallback(channel, args);
    await fs.link(String(args.staging), String(args.output)); return args.output;
  });
  const lastRun = () => s.send.mock.calls.filter(([event]) => event === 'export:run').at(-1)![1] as ExportRun;

  const done = await s.jobs.start({});
  const staging = lastRun().staging_path;
  await fs.writeFile(staging, 'encoded');
  const output = await s.jobs.publish(done.job_id, 'renderer');
  expect(await fs.readFile(staging, 'utf8')).toBe('encoded');
  await s.jobs.update(done.job_id, 'renderer', { state: 'completed' });
  expect(s.jobs.status(done.job_id)?.state).toBe('completed');
  await expect(fs.stat(staging)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readFile(output, 'utf8')).toBe('encoded');

  const failed = await s.jobs.start({});
  expect(lastRun().job_id).toBe(failed.job_id);
  await fs.writeFile(lastRun().staging_path, 'partial');
  await s.jobs.update(failed.job_id, 'renderer', { state: 'failed', fault: { error: 'ExportFailed', detail: 'encoder failed' } });
  expect(s.jobs.status(failed.job_id)?.state).toBe('failed');
  await expect(fs.stat(lastRun().staging_path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('uses the personal default for MCP options while keeping saved project settings first', async () => {
  const project = blankProject(() => crypto.randomUUID(), 'Preset project');
  Object.assign(rootComposition(project), { width: 1920, height: 1080, duration_us: 1_000_000 });
  const preset = { id: 'personal', name: 'Review', version: 1 as const, values: exportPresetValues(mergeSettings({ quality: 'custom', customBitrate: 7_000_000 })) };
  let saved: unknown = null;
  const host = { actor: { snapshot: () => project }, openedProject: () => ({ dir: 'C:/project' }), handleInvoke: async () => saved } as unknown as TsActorHost;
  const jobs = new ExportJobs({ host: () => host, send: vi.fn(), native: vi.fn(), exportPreferences: () => ({ export_presets: [preset], default_export_preset_id: preset.id }) });
  expect(await jobs.options()).toMatchObject({ settings: { custom_bitrate: 7_000_000 } });
  saved = mergeSettings({ quality: 'custom', customBitrate: 3_000_000, hwAccel: 'software', decodeEngine: 'ffmpeg' });
  expect(await jobs.options()).toMatchObject({ settings: { custom_bitrate: 3_000_000 } });
  expect(await jobs.options(preset.id)).toMatchObject({ settings: { custom_bitrate: 7_000_000, hw_accel: 'software', decode_engine: 'ffmpeg' } });
  const hd = BUILTIN_EXPORT_PRESETS.find(p => p.id === 'builtin:hd')!;
  expect(await jobs.options(hd.id)).toMatchObject({ settings: { resolution_height: hd.values.resolutionHeight, custom_bitrate: hd.values.customBitrate } });
  expect(saved).toMatchObject({ customBitrate: 3_000_000 });
  await expect(jobs.options('missing')).rejects.toMatchObject({ code: 'preset_not_found' });
  await expect(jobs.options(null)).rejects.toMatchObject({ code: 'invalid_params' });
});

it('snapshots a selected preset before awaits and replays the job after that preset is deleted', async () => {
  const preset = { id: 'personal', name: 'Review', version: 1 as const, values: exportPresetValues(mergeSettings({ quality: 'custom', customBitrate: 7_000_000 })) };
  const prefs: ExportPresetPreferences = { export_presets: [preset] };
  const s = await setup(() => prefs); s.ready();
  await expect(s.jobs.start({ preset_id: 'missing' })).rejects.toMatchObject({ code: 'preset_not_found' });
  await expect(s.jobs.start({ preset_id: null })).rejects.toMatchObject({ code: 'invalid_params' });
  expect(s.jobs.isActive()).toBe(false);
  expect(s.native).not.toHaveBeenCalled();
  const request = { preset_id: preset.id, request_id: 'selected', settings: { include_audio: false } };
  const admitted = s.jobs.start(request);
  preset.values.customBitrate = 1_000_000;
  prefs.export_presets = [];
  const job = await admitted;
  expect(job.settings.customBitrate).toBe(7_000_000);
  await s.jobs.publish(job.job_id, 'renderer');
  await s.jobs.update(job.job_id, 'renderer', { state: 'completed' });
  expect(await s.jobs.start(request)).toMatchObject({ job_id: job.job_id, state: 'completed', settings: { customBitrate: 7_000_000 } });
  await expect(s.jobs.start({ ...request, preset_id: 'builtin:hd' })).rejects.toMatchObject({ code: 'request_id_conflict' });
});

it('tells its idle listeners when the active export ends, once edits are taken again', async () => {
  const s = await setup(); s.ready();
  const writable: boolean[] = [];
  s.jobs.onIdle(() => { try { s.jobs.assertWritable(); writable.push(true); } catch { writable.push(false); } });
  const job = await s.jobs.start({});
  await s.jobs.update(job.job_id, 'renderer', { state: 'rendering', progress: 0.1 });
  expect(writable).toEqual([]);
  await s.jobs.cancel(job.job_id, USER); await s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
  expect(writable).toEqual([true]);
});

// A confirmed quit cancels the export and waits for it only so long: a stage
// that never returns must not keep the app from quitting.
describe('a quit ends the active export, settled or not', () => {
  /** The run's intermediates written as a part-done export leaves them. */
  async function partialFiles(run: ExportRun) {
    const files = [run.staging_path, run.encoded_video_path];
    cleanup.push(run.encoded_video_path);
    for (const file of files) await fs.writeFile(file, 'partial');
    return files;
  }
  async function expectEnded(s: Awaited<ReturnType<typeof setup>>, jobId: string, files: string[]) {
    expect(s.jobs.isActive()).toBe(false);
    expect(s.jobs.status(jobId)).toMatchObject({ state: 'cancelled', cancelled_by: { kind: 'app' } });
    for (const file of files) await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(s.jobs.start({})).rejects.toMatchObject({ code: 'app_closing' });
  }

  it('a cancel the renderer acknowledges ends the drain, without the bound', async () => {
    const s = await setup(); s.ready(); const job = await s.jobs.start({});
    const files = await partialFiles(s.run());
    vi.useFakeTimers();
    const drain = s.jobs.drainForQuit();
    await vi.waitFor(() => expect(s.send).toHaveBeenCalledWith('export:cancel', expect.objectContaining({ job_id: job.job_id })));
    await s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
    await drain;
    await expectEnded(s, job.job_id, files);
  });

  it('a renderer that never acknowledges the cancel holds the quit until the bound, then the job is abandoned', async () => {
    const s = await setup(); s.ready(); const job = await s.jobs.start({});
    const files = await partialFiles(s.run());
    vi.useFakeTimers();
    let drained = false;
    const drain = s.jobs.drainForQuit().then(() => { drained = true; });
    await vi.advanceTimersByTimeAsync(QUIT_EXPORT_DRAIN_MS - 1);
    // The normal cancel ran: native stopped and the renderer was asked.
    expect(s.native.mock.calls.some(([c]) => c === 'export_cancel')).toBe(true);
    expect(s.send).toHaveBeenCalledWith('export:cancel', expect.objectContaining({ job_id: job.job_id }));
    expect(drained).toBe(false);
    expect(s.jobs.isActive()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await drain;
    await expectEnded(s, job.job_id, files);
    // The renderer's late answer changes nothing.
    await expect(s.jobs.update(job.job_id, 'renderer', { state: 'failed', fault: { error: 'ExportFailed', detail: 'late' } })).rejects.toMatchObject({ code: 'stale_renderer' });
    expect(s.jobs.status(job.job_id)).toMatchObject({ state: 'cancelled' });
  });

  it('a native stop that never returns is abandoned at the bound, and its late return changes nothing', async () => {
    const s = await setup();
    // Not dispatched: once the stop returns, the cancel itself finishes the job.
    vi.useFakeTimers();
    const job = await s.jobs.start({});
    // The staging file `setup`'s native prepares; nothing else was written yet.
    const files = [path.join(s.dir, '.staged.mp4')];
    await fs.stat(files[0]);
    let stop!: () => void;
    const stopped = new Promise<void>(resolve => { stop = resolve; });
    s.native.mockImplementation(async (channel: string) => { if (channel === 'export_cancel') await stopped; return null; });
    const drain = s.jobs.drainForQuit();
    await vi.advanceTimersByTimeAsync(QUIT_EXPORT_DRAIN_MS);
    await drain;
    await expectEnded(s, job.job_id, files);
    const statuses = s.send.mock.calls.filter(([event]) => event === 'export:status').length;
    // The returning stop lets the cancel finish the job: its file removal is
    // the witness that the late finish ran up to deciding the job's state.
    const rm = vi.spyOn(fs, 'rm');
    try {
      stop();
      await vi.waitFor(() => expect(rm).toHaveBeenCalled());
      await Promise.allSettled(rm.mock.results.map(r => r.value));
      await flushMicrotasks();
    } finally { rm.mockRestore(); }
    expect(s.jobs.status(job.job_id)).toMatchObject({ state: 'cancelled', phase: 'cancelled' });
    expect(s.jobs.status(job.job_id)).not.toHaveProperty('error');
    expect(s.send.mock.calls.filter(([event]) => event === 'export:status')).toHaveLength(statuses);
  });

  it('a native stop that fails after the job was abandoned reports no cleanup failure', async () => {
    const s = await setup(); s.ready(); const job = await s.jobs.start({});
    let fail!: (error: Error) => void;
    const stopped = new Promise<void>((_, reject) => { fail = reject; });
    s.native.mockImplementation(async (channel: string) => { if (channel === 'export_cancel') await stopped; return null; });
    vi.useFakeTimers();
    const drain = s.jobs.drainForQuit();
    // The renderer settles while the stop is out: its finish waits on the same stop.
    const settled = s.jobs.update(job.job_id, 'renderer', { state: 'cancelled' });
    await vi.advanceTimersByTimeAsync(QUIT_EXPORT_DRAIN_MS);
    await drain;
    fail(new Error('sink cancel failed'));
    await settled;
    expect(s.jobs.status(job.job_id)).toMatchObject({ state: 'cancelled', phase: 'cancelled' });
    expect(s.jobs.status(job.job_id)).not.toHaveProperty('error');
  });

  it('a cancel that fails does not hold the quit: the job is abandoned at once', async () => {
    const s = await setup(); s.ready(); const job = await s.jobs.start({});
    const files = await partialFiles(s.run());
    s.native.mockImplementation(async (channel: string) => { if (channel === 'export_cancel') throw new Error('sink cancel failed'); return null; });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => { });
    try {
      // No timer advanced: the bound is never reached.
      vi.useFakeTimers();
      await s.jobs.drainForQuit();
      await expectEnded(s, job.job_id, files);
    } finally { warn.mockRestore(); }
  });
});
