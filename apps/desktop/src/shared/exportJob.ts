import type { ExportSettings } from './exportSettings';
import type { ResourceWaitReason } from './export-resources';
import type { ResourceHolder } from './resource-policy';
import type { FaultEncoder } from './exportFault';

/** `queued`: admission waits for the resource budget, for as long as it takes. */
export type ExportJobState = 'queued' | 'preparing' | 'rendering' | 'finalizing' | 'awaiting_retry' | 'completed' | 'failed' | 'cancelled';
/** Who asked for a cancel: the user (the app's UI), an agent over MCP, or the
 *  app itself (quitting, the export window gone). */
export type ExportCanceller = { kind: 'user' } | { kind: 'agent'; client: string } | { kind: 'app' };
/** A step an export took to fit this computer's memory (ADR 0206). `alone`:
 *  it ran past the working allowance, sized against the host's free memory,
 *  with the preview and new background work held. `low_memory_encoder`: the
 *  software encoder ran without look-ahead or B-frames, so the file is larger
 *  at its quality, or lower in quality at its bitrate. */
export type ExportMemoryStep = 'alone' | 'low_memory_encoder';
export const EXPORT_MEMORY_STEPS: readonly ExportMemoryStep[] = ['alone', 'low_memory_encoder'];
export interface ExportJob {
  job_id: string;
  state: ExportJobState;
  output_path: string;
  filename: string;
  settings: ExportSettings;
  range: { startUs: number; endUs: number };
  agent: boolean;
  can_cancel?: boolean;
  can_retry?: boolean;
  phase?: string;
  progress?: number;
  duration_us?: number;
  /** While `queued`: why admission waits and what holds the budget, largest
   *  first (the `ResourceBusy` holders). */
  queued?: { reason: Exclude<ResourceWaitReason, 'budget-too-small'>; holders: ResourceHolder[] };
  /** The video encoder the export runs, once chosen: the native adapter and
   *  whether it is hardware, or WebCodecs (which never says). Absent for an
   *  audio-only export. */
  encoder?: FaultEncoder;
  /** The steps the export took to fit, in the order they were taken; absent
   *  when it was admitted as asked. */
  memory_steps?: ExportMemoryStep[];
  /** A typed failure also carries its variant (`error`) and data, flat. */
  error?: { code: string; message: string; [key: string]: unknown };
  /** The first cancel asked of this job; set from then on, whatever the job ends as. */
  cancelled_by?: ExportCanceller;
}
export interface ExportRun extends ExportJob { staging_path: string; encoded_video_path: string; encoded_audio_path: string; renderer_token: string }
export const exportTerminal = (state: ExportJobState): state is 'completed' | 'failed' | 'cancelled' => ['completed', 'failed', 'cancelled'].includes(state);

/** The keys whose wire name is not the mechanical one: a range is timeline
 *  time, and its wire name says so (`t_start_us`, docs/mcp.md "Time base in
 *  the name"). */
const RENAMED: Readonly<Record<string, string>> = { startUs: 't_start_us', endUs: 't_end_us' };
const UNRENAMED: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(RENAMED).map(([k, v]) => [v, k]));

/** One wire mapping, shared by schemas, requests and results: snake_case
 *  mechanically, except the `RENAMED` keys. */
export function exportWire(value: unknown, toWire: boolean): unknown {
  if (Array.isArray(value)) return value.map(v => exportWire(v, toWire));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [
    toWire ? RENAMED[key] ?? key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`) : UNRENAMED[key] ?? key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
    exportWire(v, toWire),
  ]));
}
