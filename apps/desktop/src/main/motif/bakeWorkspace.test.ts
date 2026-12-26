import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MotifBakeWorkspace, validateBakePlan } from './bakeWorkspace';
import type { MotifCaptureService } from './captureService';
import type { MotifFrameStore } from './frameStore';
import { hashCacheKey } from '../../shared/motifs/cacheKey';
import { MOTIF_LIMITS } from '../../shared/motifs/limits';
import type { MotifBakeContent, MotifBakePlan, MotifBakeSnapshot } from '../../shared/motifs/baking';

const roots: string[] = [];
const workspaces: MotifBakeWorkspace[] = [];
function frameBytes(width = 2, height = 2) {
  const bytes = Buffer.alloc(52 + width * height * 4);
  bytes.write('WCMFRM03'); bytes.writeUInt32LE(width, 8); bytes.writeUInt32LE(height, 12);
  return bytes;
}
const content = (key: string, width = 2): MotifBakeContent => ({ cacheKey: key, hash: hashCacheKey(key), contentFrames: 1,
  ranges: [{ start: 0, end: 1 }],
  capture: { motifId: key, contentHash: key, propsJson: '{}', width, height: 2, fpsNum: 30, fpsDen: 1, durationS: 1 } });
const plan = (contents: MotifBakeContent[], generation = 1): MotifBakePlan => ({ generation, contents, live: contents, collect: true });
async function until(condition: () => boolean) {
  for (let i = 0; i < 500; i++) { if (condition()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error('Timed out waiting for bake state');
}
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'motif-workspace-test-')); roots.push(root);
  let session: { root: string; generation: number } | null = { root, generation: 1 };
  let budget = 1_000_000;
  const snapshots: MotifBakeSnapshot[] = [];
  const retain = vi.fn();
  const persist = vi.fn(async (address: { hash: string; frame: number }, args: { width: number; height: number }, subscriber: { priority: string; isCurrent: () => boolean }, store?: MotifFrameStore) => {
    expect(subscriber.priority).toBe('background');
    if (!subscriber.isCurrent()) throw new Error('superseded');
    await (await store!.prepareWrite(address.hash, address.frame))!.encoded(frameBytes(args.width, args.height));
  });
  const workspace = new MotifBakeWorkspace({
    session: () => session, capture: { persist } as unknown as MotifCaptureService,
    pause: () => undefined, diskBytes: () => budget, retain,
    publish: snapshot => snapshots.push(snapshot), framesInFlight: 3,
  });
  workspaces.push(workspace);
  return { root, workspace, retain, persist, snapshots, setSession: (next: typeof session) => { session = next; }, setBudget: (next: number) => { budget = next; } };
}
afterEach(async () => {
  for (const workspace of workspaces.splice(0)) workspace.dispose();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

describe('Motif workspace ownership', () => {
  it('retains content before discovery and persists without a renderer owner', async () => {
    const h = await fixture(); const c = content('synthetic');
    await h.workspace.reconcile(plan([c]));
    expect(h.retain).toHaveBeenLastCalledWith([path.join(h.root, 'Cache', 'raster', c.hash)]);
    await until(() => h.workspace.snapshot().statuses.synthetic?.phase === 'ready');
    expect(h.persist).toHaveBeenCalledOnce();
    expect(await h.workspace.store().inventory(c.hash)).toEqual([{ frame: 0, bytes: 68 }]);
    const before = h.snapshots.length;
    h.workspace.sync(); expect(h.snapshots).toHaveLength(before);
  });

  it('restores a complete cache and keeps discovery active with automatic baking disabled', async () => {
    const h = await fixture(); const c = content('retained');
    await (await h.workspace.store().prepareWrite(c.hash, 0))!.encoded(frameBytes());
    const snapshot = await h.workspace.reconcile({ ...plan([]), live: [c] });
    expect(snapshot.coverage.retained).toEqual([0]);
    expect(h.persist).not.toHaveBeenCalled();
    await h.workspace.reconcile(plan([c]));
    expect(h.workspace.snapshot().statuses.retained.phase).toBe('ready');
    expect(h.persist).not.toHaveBeenCalled();
  });

  it('ends a same-root reopened session and ignores its late completion', async () => {
    const h = await fixture(); const c = content('old');
    let finish!: () => void; let valid!: () => boolean;
    h.persist.mockImplementationOnce(async (_address, _args, { isCurrent }, store) => {
      valid = isCurrent;
      const writer = await store!.prepareWrite(c.hash, 0);
      await new Promise<void>(resolve => { finish = resolve; });
      await writer!.encoded(frameBytes());
    });
    await h.workspace.reconcile(plan([c])); await until(() => !!finish);
    h.setSession({ root: h.root, generation: 2 }); h.workspace.sync();
    expect(valid()).toBe(false);
    finish();
    await until(() => h.workspace.snapshot().generation === 2);
    // The late write has run its course once the persist call it belongs to has settled.
    await Promise.allSettled([h.persist.mock.results[0]!.value]);
    expect(h.workspace.snapshot().coverage).toEqual({});
    expect(await h.workspace.store().inventory(c.hash)).toEqual([]);
    await expect(h.workspace.reconcile(plan([c], 1))).rejects.toThrow('superseded');
    await h.workspace.reconcile(plan([c], 2));
    await until(() => h.workspace.snapshot().statuses.old.phase === 'ready');
  });

  it('does not continuously reset an already closed workspace', async () => {
    const h = await fixture(); h.workspace.sync();
    h.setSession(null); h.workspace.sync();
    const before = h.snapshots.length;
    expect(h.workspace.snapshot().generation).toBe(-1);
    h.workspace.snapshot(); h.workspace.sync();
    expect(h.snapshots).toHaveLength(before);
    expect(h.retain).toHaveBeenLastCalledWith([]);
  });

  it('waits for quota per content while letting smaller work finish, then resumes', async () => {
    const h = await fixture(); h.setBudget(150);
    await h.workspace.reconcile(plan([content('large', 100), content('small')]));
    await until(() => h.workspace.snapshot().statuses.small?.phase === 'ready');
    expect(h.workspace.snapshot().statuses.large).toMatchObject({ phase: 'paused', reason: 'disk' });
    h.setBudget(5000); h.workspace.wake();
    await until(() => h.workspace.snapshot().statuses.large?.phase === 'ready');
    expect(h.persist).toHaveBeenCalledTimes(2);
  });

  it('aborts collection before deleting a hash made live by a newer plan', async () => {
    const h = await fixture(); const keep = content('new');
    const store = h.workspace.store();
    await (await store.prepareWrite(keep.hash, 0))!.encoded(frameBytes());
    const original = store.collect.bind(store);
    let proceed!: () => void;
    vi.spyOn(store, 'collect').mockImplementationOnce(async (live, current) => {
      await new Promise<void>(resolve => { proceed = resolve; });
      await original(live, current);
    });
    const oldPlan = h.workspace.reconcile(plan([]));
    await until(() => !!proceed);
    const newPlan = h.workspace.reconcile(plan([keep]));
    proceed(); await Promise.all([oldPlan, newPlan]);
    expect(h.workspace.snapshot().statuses.new.phase).toBe('ready');
    expect(h.persist).not.toHaveBeenCalled();
  });

  it('keeps foreground writes that arrive during inventory in coverage and quota accounting', async () => {
    const h = await fixture(); h.setBudget(150);
    const a = content('a'), b = content('b');
    const store = h.workspace.store();
    let finish!: () => void;
    vi.spyOn(store, 'inventory').mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; }); return [];
    });
    const pending = h.workspace.reconcile({ ...plan([b]), live: [a, b] });
    await until(() => !!finish);
    await (await store.prepareWrite(a.hash, 0))!.encoded(frameBytes());
    finish(); await pending;
    await until(() => h.workspace.snapshot().statuses.b?.phase === 'paused');
    expect(h.workspace.snapshot().coverage.a).toEqual([0]);
    expect(h.workspace.snapshot().statuses.b.reason).toBe('disk');
    expect(h.persist).not.toHaveBeenCalled();
  });

  it('captures with the faces the plan was keyed with', async () => {
    const h = await fixture(); const c = content('lettered');
    c.capture.fonts = [{ family: 'Anton', sha256: 'a'.repeat(64), weight: [100, 900], italic: false }];
    expect(() => validateBakePlan(plan([c]))).not.toThrow();
    await h.workspace.reconcile(plan([c]));
    await until(() => h.workspace.snapshot().statuses.lettered?.phase === 'ready');
    expect(h.persist.mock.calls[0]![1]).toMatchObject({ fonts: c.capture.fonts });
  });

  it('rejects malformed ranges, addresses and capture inputs before scheduling', () => {
    const good = plan([content('example')]);
    expect(() => validateBakePlan(good)).not.toThrow();
    const largest = structuredClone(good);
    largest.contents[0]!.capture.width = MOTIF_LIMITS.maxDimension; largest.contents[0]!.capture.height = MOTIF_LIMITS.maxDimension;
    expect(() => validateBakePlan(largest)).not.toThrow();
    for (const mutate of [
      (p: MotifBakePlan) => { p.contents[0]!.hash = 'bad'; },
      (p: MotifBakePlan) => { p.contents[0]!.capture.width = MOTIF_LIMITS.maxDimension + 1; },
      (p: MotifBakePlan) => { p.contents[0]!.capture.height = MOTIF_LIMITS.maxDimension + 1; },
      (p: MotifBakePlan) => { p.contents[0]!.capture.width = 1.5; },
      (p: MotifBakePlan) => { p.contents[0]!.capture.propsJson = 'null'; },
      (p: MotifBakePlan) => { p.contents[0]!.ranges[0]!.end = 2; },
      (p: MotifBakePlan) => { p.sequence = [{ cacheKey: p.contents[0]!.cacheKey, ranges: [{ start: 0, end: 2 }] }]; },
      (p: MotifBakePlan) => { p.live.push(null as never); },
      (p: MotifBakePlan) => { p.contents[0]!.capture.fonts = [{ family: 'Anton', sha256: 'x', weight: 400, italic: false }]; },
    ]) {
      const malformed = structuredClone(good); mutate(malformed);
      expect(() => validateBakePlan(malformed)).toThrow('Invalid Motif bake plan');
    }
  });

  it('pins the whole incoming raster root until current complete discovery can narrow retention', async () => {
    const h = await fixture(); const c = content('ready');
    const store = h.workspace.store();
    const rootPin = path.join(h.root, 'Cache', 'raster');
    expect(h.retain).toHaveBeenLastCalledWith([rootPin]);
    let finish!: () => void;
    vi.spyOn(store, 'inventory').mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; }); return [];
    });
    const pending = h.workspace.reconcile({ ...plan([]), live: [c] });
    await until(() => !!finish);
    expect(h.retain).toHaveBeenLastCalledWith([rootPin]);
    finish(); await pending;
    expect(h.retain).toHaveBeenLastCalledWith([path.join(rootPin, c.hash)]);
    await h.workspace.reconcile({ ...plan([]), live: [c], collect: false });
    expect(h.retain).toHaveBeenLastCalledWith([rootPin]);
  });

  it('retains bootstrap protection after failed inventory and never lets an old plan narrow it', async () => {
    const h = await fixture(); const c = content('unreadable');
    const store = h.workspace.store();
    vi.spyOn(store, 'inventory').mockRejectedValueOnce(new Error('read failed'));
    await h.workspace.reconcile({ ...plan([]), live: [c] });
    expect(h.retain).toHaveBeenLastCalledWith([path.join(h.root, 'Cache', 'raster')]);
    h.workspace.dispose();
  });

  it('checks actual encoded growth for optional writers and permits no-growth replacement above target', async () => {
    const h = await fixture(); const c = content('cached');
    h.setBudget(100);
    await h.workspace.reconcile({ ...plan([]), live: [c] });
    const store = h.workspace.store();
    await (await store.prepareWrite(c.hash, 0))!.encoded(frameBytes());
    await expect((await store.prepareWrite(c.hash, 1))!.encoded(frameBytes())).rejects.toMatchObject({ code: 'disk' });
    expect(await store.has(c.hash, 1)).toBe(false);
    h.setBudget(10);
    await expect((await store.prepareWrite(c.hash, 0))!.encoded(frameBytes())).resolves.toBeUndefined();
    expect(h.workspace.snapshot().coverage.cached).toEqual([0]);
  });

  it('serializes concurrent encoded writes so only one can spend the remaining quota', async () => {
    const h = await fixture(); const c = content('concurrent'); h.setBudget(100);
    await h.workspace.reconcile({ ...plan([]), live: [c] });
    const store = h.workspace.store();
    const one = (await store.prepareWrite(c.hash, 0))!, two = (await store.prepareWrite(c.hash, 1))!;
    const results = await Promise.allSettled([one.encoded(frameBytes()), two.encoded(frameBytes())]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(await store.inventory(c.hash)).toEqual([{ frame: 0, bytes: 68 }]);
  });

  it('retains a directory the plan does not list only while it is being written', async () => {
    const h = await fixture(); const listed = content('listed'), stray = content('stray');
    await h.workspace.reconcile({ ...plan([]), live: [listed] });
    const rasterDir = (hash: string) => path.join(h.root, 'Cache', 'raster', hash);
    const store = h.workspace.store();
    expect(h.retain).toHaveBeenLastCalledWith([rasterDir(listed.hash)]);
    h.retain.mockClear();

    await (await store.prepareWrite(listed.hash, 0))!.encoded(frameBytes());
    expect(h.retain).not.toHaveBeenCalled();

    const writing = (await store.prepareWrite(stray.hash, 0))!.encoded(frameBytes());
    expect(h.retain).toHaveBeenLastCalledWith([rasterDir(listed.hash), rasterDir(stray.hash)]);
    await writing;
    expect(h.retain).toHaveBeenLastCalledWith([rasterDir(listed.hash)]);
  });
});

describe('viewer demand', () => {
  const key = 'tide';
  const request = { id: 'scene', cacheKey: key, ranges: [{ start: 3, end: 4 }, { start: 5, end: 6 }] };
  const tide = { ...content(key), contentFrames: 8 };
  const sky = { ...content('sky'), contentFrames: tide.contentFrames };
  const playback = { id: request.id, content: tide };
  const live = [tide, sky];

  it('orders missing runs before earlier automatic clips, even for the same key, without extending the bake', async () => {
    vi.useFakeTimers();
    const { workspace, persist } = await fixture();
    persist.mockImplementation(async () => {});
    const full = { ...tide, ranges: [{ start: 0, end: 8 }] };
    const base = { ...plan([sky, full]), sequence: [sky, full] };
    const stop = workspace.playbackStore()!.subscribe(request, vi.fn());
    await workspace.reconcile({ ...base, playback });
    const addresses = () => persist.mock.calls.map(([address]) => address);
    await vi.runAllTimersAsync();
    const frames = Array.from({ length: full.contentFrames }, (_, frame) => ({ hash: tide.hash, frame }));
    expect(addresses().slice(0, 2)).toEqual([frames[3], frames[5]]);
    expect(addresses()[2]).toEqual({ hash: sky.hash, frame: 0 });
    expect(addresses().slice(3).sort((a, b) => a.frame - b.frame)).toEqual(frames.filter(f => f.frame !== 3 && f.frame !== 5));
    stop();
    await vi.runAllTimersAsync();
    expect(workspace.snapshot().statuses[key]).toMatchObject({ phase: 'ready', total: full.contentFrames });
  });

  it('keeps an explicit promotion behind the viewer and never replays the retry on withdrawal', async () => {
    vi.useFakeTimers();
    const { workspace } = await fixture();
    const reconcile = vi.spyOn(workspace.jobs, 'reconcile');
    const stop = workspace.playbackStore()!.subscribe(request, vi.fn());
    const base = { ...plan([{ ...sky, explicit: true }]), live, sequence: [sky] };
    await workspace.reconcile({ ...base, playback, promoteKeys: ['sky'], retryKeys: ['sky'] });
    expect(reconcile.mock.lastCall![0]).toMatchObject({ promoteKeys: [key, 'sky'], retryKeys: ['sky'] });
    stop();
    expect(reconcile.mock.lastCall![0]).toEqual(base);
    expect(Object.keys(workspace.snapshot().statuses)).toEqual(['sky']);
  });

  it('keeps engine-only frames separate from other user ranges of the same content', async () => {
    vi.useFakeTimers();
    const { workspace } = await fixture();
    const stop = workspace.playbackStore()!.subscribe(request, vi.fn());
    await workspace.reconcile({ ...plan([tide]), playback });
    expect(workspace.snapshot().statuses[key].total).toBe(3);
    stop();
    expect(workspace.snapshot().statuses[key].total).toBe(1);
  });

  it('rejects persistent, unretained or invalid viewer captures at the plan boundary', () => {
    for (const bad of [{ ...tide, explicit: true }, content('stray'), content(key, 0)]) {
      expect(() => validateBakePlan({ ...plan([]), live, playback: { ...playback, content: bad } }))
        .toThrow('Invalid Motif bake plan');
    }
  });

  it('drops late plans for an old batch or a different key and keeps the latest user plan on withdrawal', async () => {
    vi.useFakeTimers();
    const { workspace } = await fixture();
    const stop = workspace.playbackStore()!.subscribe(request, vi.fn());
    await workspace.reconcile({ ...plan([]), live, playback });
    for (const stale of [{ ...playback, id: 'previous' }, { ...playback, content: sky }]) {
      await workspace.reconcile({ ...plan([]), live, playback: stale });
      expect(workspace.snapshot().statuses).toEqual({});
    }
    await workspace.reconcile(plan([sky]));
    stop();
    expect(Object.keys(workspace.snapshot().statuses)).toEqual(['sky']);
  });

  it('a closing view cannot restore its plan or consume publications from a reopened workspace', async () => {
    vi.useFakeTimers();
    const { workspace, setSession, root } = await fixture();
    const listener = vi.fn();
    const stop = workspace.playbackStore()!.subscribe(request, listener);
    await workspace.reconcile({ ...plan([]), live, playback });
    listener.mockClear();
    setSession(null);
    workspace.sync();
    setSession({ root, generation: 1 });
    await workspace.reconcile(plan([sky]));
    stop();
    expect(Object.keys(workspace.snapshot().statuses)).toEqual(['sky']);
    expect(listener).not.toHaveBeenCalled();
  });
});
