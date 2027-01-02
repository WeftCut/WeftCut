import { createRequire } from 'node:module';
import type { HostPressure, ResourceAllocation, ResourceStatus } from '../shared/resource-policy';
import { resourceAllocation, RESOURCE_CAPACITY_EXCEEDED } from '../shared/resource-policy';

/** The app's process tree: each process's private footprint (MiB) and their
 *  sum. File-backed pages are not in it (`resources/memory.rs`). */
export interface ResourceMemorySample {
  processMib: number; availableMib?: number | null
  /** The operating system's own verdict on host memory, where it gives one
   *  (macOS; `resources/memory.rs` `host_pressure`). */
  hostPressure?: string | null
  processes: { pid: number; mib: number }[]
}
interface NativeResources {
  resourcesConfigure(json: string): void;
  resourcesPlanExport(options: string, nativeEncoder: boolean, aloneMiB?: number): string;
  resourcesWaitForChange(revision: number): Promise<void>;
  resourcesExportWaiting(entered: boolean): void;
  resourcesReserve(threads: number, memoryMiB: number, finalizationId?: number): number;
  resourcesReserveFloor(memoryMiB: number): number;
  resourcesRelease(id: number): void;
  resourcesActivity(playing: boolean, pressured: boolean, critical: boolean): void;
  resourcesSnapshot(): string;
  resourcesMemory(): Promise<ResourceMemorySample>;
  resourcesCacheWritten(immediate: boolean): Promise<void>;
  resourcesRetainRaster(paths: string[]): void;
}
let native: NativeResources | undefined;
const getNative = () => native ??= createRequire(import.meta.url)('@weftcut/core') as NativeResources;

/** The native authority is also used by native background jobs. No per-window
 * semaphore can manufacture additional compute or working-memory capacity. */
export function configureResources(allocation: ResourceAllocation): void {
  getNative().resourcesConfigure(JSON.stringify(allocation));
  void getNative().resourcesCacheWritten(true).catch(error => console.warn('Cache maintenance could not start', error));
}
export function decoderResourceMiB(path: string): number {
  return (createRequire(import.meta.url)('@weftcut/native-decode') as { decodeMemoryMib(path: string): number }).decodeMemoryMib(path);
}
/** `aloneMiB`: admit past the working allowance, against this much host
 * memory (`resources/export_plan.rs` `reserve_export`). */
export function tryExportPlan(options: number[], nativeEncoder: boolean, aloneMiB?: number): import('../shared/export-resources').ExportAdmission {
  return JSON.parse(getNative().resourcesPlanExport(JSON.stringify(options), nativeEncoder, aloneMiB));
}
export function waitForResourceChange(revision: number): Promise<void> { return getNative().resourcesWaitForChange(revision); }
export function releaseResourceId(id: number): void { getNative().resourcesRelease(id); }
/** Queue an export waiting for admission: no new background claim is admitted
 * until every queued export leaves. Returns the leave, safe to call twice. */
export function queueExport(): () => void {
  const owner = getNative();
  owner.resourcesExportWaiting(true);
  let live = true;
  return () => { if (live) { live = false; owner.resourcesExportWaiting(false); } };
}
export function reserveDecoderResources(path: string, finalizationId?: number): () => void {
  if (!native) return () => {}; // isolated managers/tests; app bootstrap installs the authority
  const decode = createRequire(import.meta.url)('@weftcut/native-decode') as {
    configureDecodeThreads(threads: number): void; decodeMemoryMib(path: string): number;
  };
  const threads = resourceAllocation().task_threads;
  decode.configureDecodeThreads(threads);
  // Resident decoders retain memory, not an exclusive background execution
  // slot. Per-session thread caps still follow processing effort.
  return reserveResources(0, decode.decodeMemoryMib(path), finalizationId);
}
export function reserveResources(threads: number, memoryMiB: number, finalizationId?: number): () => void {
  if (!native) return () => {};
  const owner = getNative();
  let id: number;
  try { id = owner.resourcesReserve(threads, Math.ceil(memoryMiB), finalizationId); }
  catch (error) { throw new Error(`${RESOURCE_CAPACITY_EXCEEDED}: ${String(error)}`); }
  let live = true;
  return () => { if (live) { live = false; owner.resourcesRelease(id); } };
}
/** `reserveResources` for the work on screen (a Motif's current preview
 * frame): when that refuses, the floor, one claim at a time, which pressure
 * and a full ledger do not refuse; host-critical memory does. */
export function reserveFloorResources(memoryMiB: number): () => void {
  if (!native) return () => {};
  const owner = getNative();
  let id: number;
  try { id = owner.resourcesReserveFloor(Math.ceil(memoryMiB)); }
  catch (error) { throw new Error(`${RESOURCE_CAPACITY_EXCEEDED}: ${String(error)}`); }
  let live = true;
  return () => { if (live) { live = false; owner.resourcesRelease(id); } };
}
export function setResourceActivity(playing: boolean, pressured: boolean, critical = pressured): void {
  getNative().resourcesActivity(playing, pressured, critical);
  backgroundPause = pressured ? 'memory' : playing && !resourceAllocation().background_playback ? 'playback' : undefined;
  for (const notify of resourceObservers) notify();
}
let backgroundPause: 'memory' | 'playback' | undefined;
const resourceObservers = new Set<() => void>();
export function backgroundResourcePause(): 'memory' | 'playback' | undefined { return backgroundPause; }
export function onBackgroundResourceChange(notify: () => void): () => void {
  resourceObservers.add(notify); return () => { resourceObservers.delete(notify); };
}
export function retainRasterDirectories(paths: string[]): void { getNative().resourcesRetainRaster(paths); }
export function resourceSnapshot(): Pick<ResourceStatus, 'active' | 'waiting' | 'reserved_mib' | 'cpu_threads' | 'holders'> {
  return JSON.parse(getNative().resourcesSnapshot());
}
export function processTreeMemory(): Promise<ResourceMemorySample> { return getNative().resourcesMemory(); }
let processMemory: { total: number; byPid: ReadonlyMap<number, number> } | null = null;
/** The app's process-tree memory from the last fresh sample (resourceIpc),
 * null without one. Capture hosts are in it: each is a renderer process. */
export function processMemoryMiB(): number | null { return processMemory?.total ?? null; }
/** One process's share of `processMemoryMiB`, null when the last sample lacks it. */
export function processMemoryOf(pid: number): number | null { return processMemory?.byPid.get(pid) ?? null; }
/** A total without `processes` keeps the last per-process figures: the total
 * is the pressure reading, which outlives the sample it came from until it
 * expires (`MEMORY_SAMPLE_TTL_MS`). */
export function noteProcessMemory(total: number | null, processes?: ResourceMemorySample['processes']): void {
  if (total === null) processMemory = null;
  else processMemory = { total, byPid: processes ? new Map(processes.map(p => [p.pid, p.mib])) : processMemory?.byPid ?? new Map() };
}
export function notifyResourceCacheWrite(): void {
  void native?.resourcesCacheWritten(false).catch(error => console.warn('Cache maintenance could not start', error));
}

/** Keep brief telemetry gaps from toggling admission, but expire each signal
 * before the 15-second interactive deadline. Reservations still limit work
 * when OS telemetry is unavailable. Zero is valid; missing/invalid is not. */
export const MEMORY_SAMPLE_TTL_MS = 10_000;
export function createMemoryPressure(now: () => number = () => performance.now()) {
  type Reading = { value: number; at: number };
  let process: Reading | null = null;
  let host: Reading | null = null;
  let verdict: { value: HostPressure; at: number } | null = null;
  let appPressure = false;
  let scarce = false;
  const critical = () => scarce || verdict?.value === 'critical';
  const valid = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const named = (level: string | null | undefined): level is HostPressure => level === 'normal' || level === 'warning' || level === 'critical';
  return {
    critical,
    /** The operating system's verdict while it is fresh. Only `critical`
     *  acts: `warning` is reported, and refuses nothing. */
    hostPressure: (): HostPressure | null => verdict?.value ?? null,
    readings: () => ({ processMib: process?.value ?? null, availableMib: host?.value ?? null }),
    update(usedMiB: number | null, targetMiB: number, availableMiB: number | null | undefined, hostPressure?: string | null) {
      const at = now();
      if (valid(usedMiB)) process = { value: usedMiB, at };
      if (valid(availableMiB)) host = { value: availableMiB, at };
      if (named(hostPressure)) verdict = { value: hostPressure, at };
      if (process && at - process.at >= MEMORY_SAMPLE_TTL_MS) process = null;
      if (host && at - host.at >= MEMORY_SAMPLE_TTL_MS) host = null;
      if (verdict && at - verdict.at >= MEMORY_SAMPLE_TTL_MS) verdict = null;
      if (!process) appPressure = false;
      else if (process.value > targetMiB) appPressure = true;
      else if (process.value < targetMiB * .8) appPressure = false;
      if (!host) scarce = false;
      else if (host.value < 256) scarce = true;
      else if (host.value > 512) scarce = false;
      return appPressure || critical();
    },
  };
}
