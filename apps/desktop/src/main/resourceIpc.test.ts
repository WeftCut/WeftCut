import { EventEmitter } from 'node:events';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handles: new Map<string, (...args: any[]) => any>(),
  listeners: new Map<string, (...args: any[]) => any>(),
  plan: vi.fn(), wait: vi.fn(), releaseId: vi.fn(), queue: vi.fn(), leave: vi.fn(), quit: [] as (() => void)[], reserve: vi.fn(), activity: vi.fn(), memory: vi.fn(), windows: vi.fn(() => [] as any[]),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: any) => mocks.handles.set(name, fn), on: (name: string, fn: any) => mocks.listeners.set(name, fn) },
  BrowserWindow: { getAllWindows: mocks.windows }, app: { once: (_: string, fn: () => void) => mocks.quit.push(fn) },
}));
vi.mock('./resources', async importOriginal => ({
  ...await importOriginal<object>(), reserveResources: mocks.reserve, setResourceActivity: mocks.activity,
  tryExportPlan: mocks.plan, waitForResourceChange: mocks.wait, releaseResourceId: mocks.releaseId, queueExport: mocks.queue, processTreeMemory: mocks.memory, resourceSnapshot: () => ({ active: 0, waiting: 0, reserved_mib: 0, cpu_threads: 0 }),
}));
import { installResourceIpc, resolveExportFinalization } from './resourceIpc';
import { MEMORY_SAMPLE_TTL_MS } from './resources';
import { exportAloneReserveMiB } from '../shared/resource-policy';

const sender = (id: number) => Object.assign(new EventEmitter(), { id, isDestroyed: () => false, send: vi.fn() });
const acquire = (owner: EventEmitter, id = 'lease') => mocks.handles.get('resources:acquire')!({ sender: owner }, { id, memoryMiB: 64, threads: 0 });
beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks();
  mocks.windows.mockReturnValue([]);
  mocks.memory.mockResolvedValue({ processMib: 100, availableMib: 2048 });
  mocks.reserve.mockImplementation(() => vi.fn());
  mocks.queue.mockReturnValue(mocks.leave);
  installResourceIpc();
});
afterEach(() => { mocks.quit.splice(0).forEach(fn => fn()); vi.useRealTimers(); });

it('cannot release another window allocation, and releases each lease once on crash', () => {
  const a = sender(1), b = sender(2);
  acquire(a, 'a-only'); acquire(b, 'b-only');
  const [releaseA, releaseB] = mocks.reserve.mock.results.map(result => result.value);
  mocks.listeners.get('resources:release')!({ sender: b }, 'a-only');
  expect(releaseA).not.toHaveBeenCalled();
  b.emit('render-process-gone'); b.emit('destroyed');
  expect(releaseB).toHaveBeenCalledOnce(); expect(releaseA).not.toHaveBeenCalled();
  a.emit('destroyed'); expect(releaseA).toHaveBeenCalledOnce();
});
it('full navigation returns allocations and removes listeners before re-registering', () => {
  const owner = sender(3);
  acquire(owner);
  const release = mocks.reserve.mock.results[0].value;
  owner.emit('did-navigate-in-page', {}, 'app://here#there', true);
  expect(release).not.toHaveBeenCalled();
  owner.emit('did-navigate', {}, 'app://next');
  expect(release).toHaveBeenCalledOnce();
  expect(owner.listenerCount('destroyed')).toBe(0);
  expect(owner.listenerCount('did-navigate')).toBe(0);
  acquire(owner); expect(owner.listenerCount('destroyed')).toBe(1);
  owner.emit('destroyed');
});
it('returns what the outgoing document acquires between the start of a navigation and its commit', () => {
  const owner = sender(5);
  acquire(owner, 'early');
  owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  acquire(owner, 'late');
  const [early, late] = mocks.reserve.mock.results.map(result => result.value);
  expect(early).not.toHaveBeenCalled();
  owner.emit('did-navigate', {}, 'app://next');
  expect(early).toHaveBeenCalledOnce(); expect(late).toHaveBeenCalledOnce();
  // The incoming document starts with nothing held.
  acquire(owner, 'late'); owner.emit('destroyed');
  expect(mocks.reserve.mock.results[2].value).toHaveBeenCalledOnce();
});
it('a navigation that never commits leaves the live document its allocations', () => {
  const owner = sender(6);
  acquire(owner);
  const release = mocks.reserve.mock.results[0].value;
  owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  owner.emit('did-stop-loading');
  expect(release).not.toHaveBeenCalled();
  owner.emit('destroyed'); expect(release).toHaveBeenCalledOnce();
});
it('rejects duplicate or malformed requests before allocating again', () => {
  const owner = sender(4); acquire(owner);
  expect(() => acquire(owner)).toThrow('Invalid resource request');
  expect(() => mocks.handles.get('resources:acquire')!({ sender: owner }, { id: 'bad', memoryMiB: Infinity, threads: 0 })).toThrow();
  expect(mocks.reserve).toHaveBeenCalledOnce(); owner.emit('destroyed');
});
it('rejects memory values that would wrap at the native uint32 boundary', () => {
  const owner = sender(9);
  for (const memoryMiB of [2 ** 32, 2 ** 32 + 64, Number.MAX_SAFE_INTEGER]) {
    expect(() => mocks.handles.get('resources:acquire')!({ sender: owner }, { id: 'overflow', memoryMiB, threads: 0 })).toThrow('Invalid resource request');
  }
  expect(mocks.reserve).not.toHaveBeenCalled(); owner.emit('destroyed');
});
it('combines playback across windows and drops playback state when the owner dies', () => {
  const a = sender(5), b = sender(6), playing = mocks.listeners.get('resources:playing')!;
  playing({ sender: a }, true); playing({ sender: b }, false);
  expect(mocks.activity).toHaveBeenLastCalledWith(true, false, false);
  a.emit('destroyed'); expect(mocks.activity).toHaveBeenLastCalledWith(false, false, false);
  b.emit('destroyed');
});
it('does not publish into destroyed contents or after quit starts', async () => {
  const send = vi.fn(() => { throw new Error('Object has been destroyed'); });
  mocks.windows.mockReturnValue([{ isDestroyed: () => false, webContents: { isDestroyed: () => true, send } }]);
  const owner = sender(7); acquire(owner); owner.emit('destroyed');
  expect(send).not.toHaveBeenCalled();
  mocks.quit.forEach(fn => fn()); mocks.activity.mockClear();
  await vi.advanceTimersByTimeAsync(2000);
  expect(mocks.activity).not.toHaveBeenCalled();
});
it('keeps admission open when host memory is reclaimable despite few free pages', async () => {
  // macOS CI: ~510 MiB RSS against a 2304 MiB target, 127 MiB free.
  // A native sample must carry available RAM (including reclaimable pages).
  const free = vi.spyOn(os, 'freemem').mockReturnValue(127 * 1048576);
  mocks.memory.mockResolvedValue({ processMib: 510, availableMib: 2048 });
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.activity).toHaveBeenLastCalledWith(false, false, false);
    expect(mocks.handles.get('resources:status')!({ sender: sender(8) })).toMatchObject({
      memory_mib: 510, available_memory_mib: 2048, pressure: 'normal',
    });
  } finally { free.mockRestore(); }
});
it('closes admission while the system reports critical memory pressure, and publishes the level', async () => {
  mocks.memory.mockResolvedValue({ processMib: 510, availableMib: 6000, hostPressure: 'critical' });
  await vi.advanceTimersByTimeAsync(1000);
  expect(mocks.activity).toHaveBeenLastCalledWith(false, true, true);
  expect(mocks.handles.get('resources:status')!({ sender: sender(8) })).toMatchObject({ host_pressure: 'critical', pressure: 'constrained' });
  mocks.memory.mockResolvedValue({ processMib: 510, availableMib: 6000, hostPressure: 'warning' });
  await vi.advanceTimersByTimeAsync(1000);
  expect(mocks.activity).toHaveBeenLastCalledWith(false, false, false);
  expect(mocks.handles.get('resources:status')!({ sender: sender(8) })).toMatchObject({ host_pressure: 'warning', pressure: 'normal' });
});
it('closes admission for real host pressure and only reopens after recovery', async () => {
  mocks.memory.mockResolvedValue({ processMib: 510, availableMib: 200 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(mocks.activity).toHaveBeenLastCalledWith(false, true, true);
  mocks.memory.mockRejectedValue(new Error('sample unavailable'));
  await vi.advanceTimersByTimeAsync(1000);
  expect(mocks.activity).toHaveBeenLastCalledWith(false, true, true);
  mocks.memory.mockResolvedValue({ processMib: 510, availableMib: 400 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(mocks.activity).toHaveBeenLastCalledWith(false, true, true);
  mocks.memory.mockResolvedValue({ processMib: 510, availableMib: 2048 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(mocks.activity).toHaveBeenLastCalledWith(false, false, false);
});

it('expires pressure and reported usage after repeated telemetry failures', async () => {
  mocks.memory.mockResolvedValue({ processMib: 510, availableMib: 200 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(mocks.activity).toHaveBeenLastCalledWith(false, true, true);
  mocks.memory.mockRejectedValue(new Error('sample unavailable'));
  await vi.advanceTimersByTimeAsync(MEMORY_SAMPLE_TTL_MS - 1000);
  expect(mocks.activity).toHaveBeenLastCalledWith(false, true, true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(mocks.activity).toHaveBeenLastCalledWith(false, false, false);
  const owner = sender(40);
  expect(mocks.handles.get('resources:status')!({ sender: owner })).toMatchObject({
    memory_mib: null, available_memory_mib: undefined, memory_scope: 'unavailable', pressure: 'normal',
  });
  owner.emit('destroyed');
  mocks.memory.mockResolvedValue({ processMib: 510, availableMib: 0 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(mocks.activity).toHaveBeenLastCalledWith(false, true, true);
});

it('ages pressure during a hung query and ignores its late result', async () => {
  mocks.memory.mockResolvedValue({ processMib: 510, availableMib: 200 });
  await vi.advanceTimersByTimeAsync(1000);
  let complete!: (sample: { processMib: number; availableMib: number }) => void;
  mocks.memory.mockReturnValue(new Promise(resolve => { complete = resolve; }));
  await vi.advanceTimersByTimeAsync(1000);
  const started = mocks.memory.mock.calls.length;
  await vi.advanceTimersByTimeAsync(MEMORY_SAMPLE_TTL_MS);
  expect(mocks.activity).toHaveBeenLastCalledWith(false, false, false);
  expect(mocks.memory).toHaveBeenCalledTimes(started);
  complete({ processMib: 510, availableMib: 0 });
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.activity).toHaveBeenLastCalledWith(false, false, false);
  mocks.memory.mockResolvedValue({ processMib: 510, availableMib: 200 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(mocks.activity).toHaveBeenLastCalledWith(false, true, true);
});

it('keeps fresh app pressure when host telemetry alone becomes unavailable', async () => {
  mocks.memory.mockResolvedValue({ processMib: 510, availableMib: 200 });
  await vi.advanceTimersByTimeAsync(1000);
  mocks.memory.mockResolvedValue({ processMib: 40000, availableMib: null });
  await vi.advanceTimersByTimeAsync(MEMORY_SAMPLE_TTL_MS);
  expect(mocks.activity).toHaveBeenLastCalledWith(false, true, false);
  mocks.memory.mockResolvedValue({ processMib: 510, availableMib: null });
  await vi.advanceTimersByTimeAsync(1000);
  expect(mocks.activity).toHaveBeenLastCalledWith(false, false, false);
});

it('finalization tokens belong to one renderer and expire on release or reload', async () => {
  const owner = sender(20);
  mocks.plan.mockReturnValue({ kind: 'admitted', id: 42, index: 0 });
  const plan = (id: string) => mocks.handles.get('resources:plan-export')!({ sender: owner }, { id, options: [64], nativeEncoder: false });
  await plan('export-a');
  expect(resolveExportFinalization(20, 'export-a')).toBe(42);
  expect(() => resolveExportFinalization(21, 'export-a')).toThrow('expired');
  await expect(plan('export-a')).rejects.toThrow('Invalid');
  mocks.listeners.get('resources:release')!({ sender: owner }, 'export-a');
  expect(() => resolveExportFinalization(20, 'export-a')).toThrow('expired');
  expect(mocks.releaseId).toHaveBeenCalledExactlyOnceWith(42);
  await plan('export-b');
  owner.emit('did-navigate', {}, 'app://next');
  expect(() => resolveExportFinalization(20, 'export-b')).toThrow('expired');
  expect(mocks.releaseId).toHaveBeenCalledTimes(2);
});

const planRequest = { id: 'plan-a', options: [900, 800], nativeEncoder: true };
it('export plans are owner-scoped and children borrow the same native reservation', async () => {
  const owner = sender(31);
  mocks.plan.mockReturnValue({ kind: 'admitted', id: 93, index: 1 });
  expect(await mocks.handles.get('resources:plan-export')!({ sender: owner }, planRequest)).toEqual({ index: 1, alone: false, lean: false });
  expect(() => resolveExportFinalization(32, 'plan-a')).toThrow('expired');
  mocks.handles.get('resources:acquire')!({ sender: owner }, { id:'child', memoryMiB:200, threads:0, finalizationToken:'plan-a' });
  expect(mocks.reserve).toHaveBeenCalledWith(0,200,93);
  owner.emit('destroyed');
  expect(mocks.releaseId).toHaveBeenCalledExactlyOnceWith(93);
  expect(() => resolveExportFinalization(31,'plan-a')).toThrow('expired');
});
it.each(['release', 'destroyed', 'navigation'])('cancels queued admission on %s without retaining a reservation', async action => {
  const owner=sender(33);
  mocks.plan.mockReturnValue({kind:'blocked',reason:'busy',requestedMiB:800,availableMiB:0,workMiB:921,revision:4});
  mocks.wait.mockReturnValue(new Promise(() => {}));
  const pending=mocks.handles.get('resources:plan-export')!({sender:owner},planRequest);
  const rejected=expect(pending).rejects.toThrow();
  expect(mocks.handles.get('resources:status')!({sender:owner}).waiting).toBe(1);
  expect(mocks.queue).toHaveBeenCalledOnce(); expect(mocks.leave).not.toHaveBeenCalled();
  if(action==='release') mocks.listeners.get('resources:release')!({sender:owner},'plan-a');
  else if(action==='navigation') owner.emit('did-navigate',{},'app://next');
  else owner.emit('destroyed');
  await rejected;
  expect(mocks.handles.get('resources:status')!({sender:owner}).waiting).toBe(0);
  expect(mocks.leave).toHaveBeenCalledOnce();
  expect(mocks.releaseId).not.toHaveBeenCalled();
  expect(() => resolveExportFinalization(33,'plan-a')).toThrow('expired');
  owner.emit('destroyed');
});

it('retires preview texture caches before admission and export pools before returning the parent', async () => {
  const order: string[]=[];
  const owner=sender(34);
  installResourceIpc(undefined,{prepare: () => order.push('preview retired'),retire: () => order.push('export retired')});
  mocks.plan.mockImplementation(() => {order.push('admitted');return {kind:'admitted',id:94,index:0}});
  mocks.releaseId.mockImplementation(() => order.push('released'));
  await mocks.handles.get('resources:plan-export')!({sender:owner},planRequest);
  mocks.listeners.get('resources:release')!({sender:owner},'plan-a');
  expect(order).toEqual(['preview retired','admitted','export retired','released']);
  owner.emit('destroyed');
});

const tooLarge = { kind: 'blocked', reason: 'budget-too-small', requestedMiB: 800, availableMiB: 600, workMiB: 600, revision: 1 };
it('an export too large for the allowance is offered the host\'s free memory less the reserve, from a fresh reading', async () => {
  const owner = sender(41);
  const samples = mocks.memory.mock.calls.length;
  mocks.memory.mockResolvedValue({ processMib: 100, availableMib: 9000 });
  mocks.plan.mockImplementation((_options: number[], _native: boolean, alone?: number) => alone === undefined ? tooLarge : { kind: 'admitted', id: 95, index: 0 });
  expect(await mocks.handles.get('resources:plan-export')!({ sender: owner }, { ...planRequest, lean: [700] })).toEqual({ index: 0, alone: true, lean: false });
  expect(mocks.memory.mock.calls.length).toBe(samples + 1);
  expect(mocks.plan).toHaveBeenLastCalledWith([900, 800], true, 9000 - exportAloneReserveMiB(os.totalmem() / 1048576));
  owner.emit('destroyed');
});
it('an unreadable host memory leaves only the rungs within the allowance', async () => {
  const owner = sender(42);
  mocks.memory.mockRejectedValue(new Error('no reading'));
  mocks.plan.mockImplementation((options: number[]) => options[0] === 700 ? { kind: 'admitted', id: 96, index: 0 } : tooLarge);
  expect(await mocks.handles.get('resources:plan-export')!({ sender: owner }, { ...planRequest, lean: [700] })).toEqual({ index: 0, alone: false, lean: true });
  expect(mocks.plan.mock.calls.every(call => call.length === 2)).toBe(true);
  owner.emit('destroyed');
});
it('rejects low-memory plans that are not plan sizes', async () => {
  const owner = sender(43);
  for (const lean of [[], [32], [1.5], 'x', new Array(9).fill(64)]) {
    await expect(mocks.handles.get('resources:plan-export')!({ sender: owner }, { ...planRequest, lean })).rejects.toThrow('Invalid export resource plans');
  }
  expect(mocks.plan).not.toHaveBeenCalled();
  owner.emit('destroyed');
});
