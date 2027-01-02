import { admitExport } from './exportAdmission';
import type { ExportPlanRequest } from '../shared/export-resources';
import { tryExportPlan, waitForResourceChange, releaseResourceId, decoderResourceMiB, queueExport } from './resources';
import { app, BrowserWindow, ipcMain } from 'electron';
import os from 'node:os';
import { exportAloneReserveMiB, resourceAllocation } from '../shared/resource-policy';
import { documentOwner } from './frameCarrier/documentOwner';
import type { ResourceStatus } from '../shared/resource-policy';
import { reserveResources, createMemoryPressure, MEMORY_SAMPLE_TTL_MS, resourceSnapshot, setResourceActivity, processTreeMemory, noteProcessMemory, type ResourceMemorySample } from './resources';

const finalizationOwners = new Map<number, Map<string, number>>();
/** Only main translates an owner-scoped token to a native reservation. */
export function resolveExportFinalization(senderId: number, token: unknown): number | undefined {
  if (token === undefined) return undefined;
  const id = typeof token === 'string' ? finalizationOwners.get(senderId)?.get(token) : undefined;
  if (id === undefined) throw new Error('Export finalization reservation expired');
  return id;
}

/** Owner-scoped renderer leases. They belong to the sender's document: its end
 * (`documentOwner`) returns every outstanding lease. A sender cannot release
 * another window's allocation. */
export function installResourceIpc(onDiagnostic?: (snapshot: { status: ResourceStatus; allocation: ReturnType<typeof resourceAllocation> }) => void, exportResources?: { prepare(sender: Electron.WebContents): void; retire(sender: Electron.WebContents, id: number): void }) {
  const owners = new Map<number, { releases: Map<string, () => void>; pending: Map<string, AbortController>; playing: boolean }>();
  const pressure = createMemoryPressure();
  let quitting = false;
  let status: ResourceStatus = { memory_mib: null, memory_scope: 'unavailable', pressure: 'normal',
    active: 0, waiting: 0, reserved_mib: 0, cpu_threads: 0 };
  const publish = () => {
    if (quitting) return;
    setResourceActivity([...owners.values()].some(owner => owner.playing), status.pressure === 'constrained', pressure.critical());
    for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) {
      const contents = win.webContents;
      // WebContents destruction precedes BrowserWindow destruction on quit.
      if (!contents.isDestroyed()) contents.send('evt:resources:changed', { renderers: Math.max(1, owners.size), pressure: status.pressure });
    }
  };
  const ownerFor = (sender: Electron.WebContents) => {
    const known = owners.get(sender.id);
    if (known) return known;
    const owner = { releases: new Map<string, () => void>(), pending: new Map<string, AbortController>(), playing: false };
    owners.set(sender.id, owner);
    documentOwner(sender).onGone(() => {
      owners.delete(sender.id);
      finalizationOwners.delete(sender.id);
      for (const pending of owner.pending.values()) pending.abort();
      for (const release of owner.releases.values()) release();
      publish();
    });
    publish();
    return owner;
  };
  ipcMain.handle('resources:estimate-decoder', (_event, path: string) => {
    if (typeof path !== 'string' || !path) throw new Error('Invalid decoder path');
    return decoderResourceMiB(path);
  });
  const planSizes = (sizes: unknown): sizes is number[] => Array.isArray(sizes) && sizes.length > 0 && sizes.length <= 8
    && sizes.every(n => Number.isSafeInteger(n) && n >= 64 && n <= 0xffff_ffff);
  /** What an export alone may take: the host's available memory now, less
   * the reserve it leaves free. A fresh reading, not the sampler's last:
   * the export has just closed the preview's decoders. */
  const exportSpare = async (): Promise<number | null> => {
    const available = (await processTreeMemory().catch(() => null))?.availableMib;
    return typeof available === 'number' && Number.isFinite(available) ? available - exportAloneReserveMiB(os.totalmem() / 1048576) : null;
  };
  ipcMain.handle('resources:plan-export', async (event, request: ExportPlanRequest) => {
    const owner = ownerFor(event.sender);
    if (!request || typeof request.id !== 'string' || !request.id || request.id.length > 128
      || owner.releases.has(request.id) || owner.pending.has(request.id)
      || typeof request.nativeEncoder !== 'boolean' || !planSizes(request.options)
      || request.lean !== undefined && !planSizes(request.lean)) throw new Error('Invalid export resource plans');
    if (owner.pending.size >= 32) throw new Error('resource-capacity-exceeded: Too many queued exports');
    exportResources?.prepare(event.sender);
    const controller = new AbortController();
    owner.pending.set(request.id, controller);
    try {
      const admitted = await admitExport(request, {
        tryPlan: tryExportPlan, spare: exportSpare, wait: waitForResourceChange, release: releaseResourceId, queue: queueExport,
        waiting: block => { if (!event.sender.isDestroyed()) event.sender.send('resources:export-waiting', { id: request.id, ...block }); },
      }, controller.signal);
      if (controller.signal.aborted) { releaseResourceId(admitted.id); controller.signal.throwIfAborted(); }
      const tokens = finalizationOwners.get(event.sender.id) ?? new Map<string, number>();
      tokens.set(request.id, admitted.id); finalizationOwners.set(event.sender.id, tokens);
      owner.releases.set(request.id, () => { exportResources?.retire(event.sender, admitted.id); releaseResourceId(admitted.id); });
      return { index: admitted.index, alone: admitted.alone, lean: admitted.lean };
    } finally { owner.pending.delete(request.id); }
  });
  ipcMain.handle('resources:acquire', (event, request: { id: string; memoryMiB: number; threads: number; finalizationToken?: string }) => {
    const owner = ownerFor(event.sender);
    if (!request || typeof request.id !== 'string' || request.id.length > 128 || owner.releases.has(request.id) || owner.pending.has(request.id)
      || !Number.isSafeInteger(request.memoryMiB) || request.memoryMiB < 1 || request.memoryMiB > 0xffff_ffff
      || !Number.isSafeInteger(request.threads) || request.threads < 0 || request.threads > 1024) throw new Error('Invalid resource request');
    owner.releases.set(request.id, reserveResources(request.threads, request.memoryMiB, resolveExportFinalization(event.sender.id, request.finalizationToken)));
  });
  ipcMain.on('resources:release', (event, id: string) => {
    const owner = owners.get(event.sender.id);
    owner?.pending.get(id)?.abort();
    finalizationOwners.get(event.sender.id)?.delete(id);
    owner?.releases.get(id)?.(); owner?.releases.delete(id);
  });
  ipcMain.on('resources:playing', (event, playing: boolean) => {
    ownerFor(event.sender).playing = playing === true; publish();
  });
  const currentStatus = () => ({ ...status, waiting: status.waiting + [...owners.values()].reduce((sum, owner) => sum + owner.pending.size, 0) });
  ipcMain.handle('resources:status', event => { ownerFor(event.sender); return currentStatus(); });
  let sampling = false;
  let lastDiagnostic = 0;
  const publishMemory = (memory?: ResourceMemorySample) => {
    const constrained = pressure.update(memory?.processMib ?? null, resourceAllocation().memory_mib, memory?.availableMib, memory?.hostPressure);
    const readings = pressure.readings();
    noteProcessMemory(readings.processMib, memory?.processes);
    status = { ...resourceSnapshot(), memory_mib: readings.processMib, available_memory_mib: readings.availableMib ?? undefined,
      host_pressure: pressure.hostPressure() ?? undefined,
      memory_scope: readings.processMib === null ? 'unavailable' : 'process-tree', pressure: constrained ? 'constrained' : 'normal' };
    if (Date.now() - lastDiagnostic >= 10_000) {
      lastDiagnostic = Date.now();
      onDiagnostic?.({ status: currentStatus(), allocation: resourceAllocation() });
    }
    publish();
  };
  const sample = async () => {
    if (quitting) return;
    let ownsQuery = false;
    try {
      // Age telemetry even while a native query is pending. A failed/hung query
      // must not retain yesterday's pressure or display it as current usage.
      publishMemory();
      if (sampling) return;
      sampling = true;
      ownsQuery = true;
      const startedAt = performance.now();
      const memory = await processTreeMemory();
      if (quitting || performance.now() - startedAt >= MEMORY_SAMPLE_TTL_MS) return;
      publishMemory(memory);
    } catch { /* The heartbeat expires old readings without manufacturing zero. */ }
    finally { if (ownsQuery) sampling = false; }
  };
  const timer = setInterval(sample, 1000); timer.unref(); void sample();
  app.once('will-quit', () => { quitting = true; clearInterval(timer); });
}
