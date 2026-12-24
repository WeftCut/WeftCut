import { activeTrackSolo, trackAudioEnabled } from '../shared/trackAudio';
import { applyExportPreset, exportPresetLibrary, initialExportSettings, type ExportPreset, type ExportPresetPreferences } from '../shared/export-presets';
import type { ExportSettings } from '../shared/exportSettings';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import type { TsActorHost } from './state/ts-actor-host';
import { rootComposition, type Layer, type Project } from './state/model';
import { mediaLabel } from './state/summary';
import type { UnavailableMotif } from '../shared/motifs/projectMotifs';
import { snapFrameRound } from './state/snap';
import { enterClock, rootAt, ROOT_CLOCK, type CompositionClock } from '../renderer/render/compositionClock';
import { resolveExportRequest, resolveExportOptions, EXPORT_COMPATIBILITY, ExportValidationError } from '../shared/exportValidation';
import { exportTerminal, exportWire, type ExportCanceller, type ExportJob, type ExportRun } from '../shared/exportJob';
import { QUIT_EXPORT_DRAIN_MS } from '../shared/tuning';
import { decodeExportFault, faultJobCode, faultMessage, faultOptions, faultsData, faultsMessage, faultsOf, isExportFault, type ExportFault, type FaultEncoder, type FaultOf } from '../shared/exportFault';
import { describeFault } from './mcp/faultText';
import { installFolderRefusal, insideInstallFolder } from './installFolder';

/** Rendered stills: JPEG bytes per time, or one labelled sheet of them. */
export interface StillsResult {
  /** Without `sheet`, each frame's JPEG; with it, the times and sizes only.
   *  `omitted`: what `without` skipped on this frame (it held effects). */
  frames: Array<{ t_us: number; width: number; height: number; jpeg?: Uint8Array; omitted?: string[] }>;
  sheet?: { width: number; height: number; jpeg: Uint8Array };
}

export class ExportJobError extends Error {
  constructor(readonly code: string, message: string, readonly data?: unknown) { super(message); }
}
interface Entry {
  view: ExportJob; staging: string; video: string; audio: string; policy: 'rename' | 'fail' | 'overwrite';
  session: string; renderer?: string; dispatched: boolean; cancelling: boolean;
  published: boolean; prepared?: boolean; timer?: ReturnType<typeof setTimeout>; preparation: Promise<void>;
  publishing?: Promise<string>; finishing?: Promise<void>; stopping?: Promise<unknown>;
  /** Ended by a quit before its cancel settled (`drainForQuit`): whatever settles later changes nothing. */
  abandoned?: boolean;
  /** What a rerun (`from_job_id`) starts from, once the plan resolved: the
   *  path the job asked for (publication may have numbered the file) and
   *  whether it was allowed experimental 10-bit. */
  rerun?: { destination: string; allow10: boolean };
}
/** A finished job a start reruns, in the shape `request()` takes. */
interface RerunBase { settings: ExportSettings; range: ExportJob['range']; destination: string; policy: Entry['policy']; allow10: boolean }
/** A start request as it resolved: what it exports and where. */
interface Requested { resolved: ReturnType<typeof resolveExportRequest>; destination: string; allow10: boolean }
/** A start the gate passed, with the staging file publication's probe left
 *  in the destination's folder. */
interface Gated extends Requested { staging: string }
interface Deps {
  host: () => TsActorHost | null;
  native: (channel: string, args: Record<string, unknown>) => Promise<unknown>;
  send: (event: string, payload: unknown) => void;
  exportPreferences?: () => ExportPresetPreferences;
  readyTimeoutMs?: number;
  generation?: () => number;
  /** `installFolder()`: no export is written inside it. */
  installFolder?: string | null;
}
const canonical = (v: unknown): string => JSON.stringify(v, (_k, value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
/** The longest file name an export's folder takes: 255 UTF-16 code units on
 *  Windows (NTFS), 255 bytes of UTF-8 elsewhere (ext4; APFS is held to the
 *  same). A longer name fails only at publication, after the whole render. */
const NAME_LIMIT = 255;
/** The most `on_conflict: rename` adds to a name: ` (9999)`, the last number
 *  publication tries (`publish` in native/src/export/publication.rs). */
const RENAME_SUFFIX = ' (9999)';
/** A name's length as the platform's file systems count it. */
export function exportNameLength(name: string, platform: NodeJS.Platform = process.platform): number {
  return platform === 'win32' ? name.length : Buffer.byteLength(name, 'utf8');
}
/** Why `name` cannot be published under `policy`, or null. A rename may add
 *  its number, so under it the name keeps room for one. */
export function exportNameIssue(name: string, policy: 'rename' | 'fail' | 'overwrite', platform: NodeJS.Platform = process.platform): string | null {
  const most = NAME_LIMIT - (policy === 'rename' ? exportNameLength(RENAME_SUFFIX, platform) : 0);
  const length = exportNameLength(name, platform);
  if (length <= most) return null;
  const unit = platform === 'win32' ? 'characters' : 'bytes';
  return `The file name is ${length} ${unit} long; a file name here holds at most ${most}${policy === 'rename' ? ', leaving room for the number a rename may add' : ''} — choose a shorter name`;
}
/** A default name's stem leaves room for the extension and a rename's number. */
const DEFAULT_STEM_BYTES = NAME_LIMIT - '.mp4'.length - RENAME_SUFFIX.length;
export function exportBasename(name: string): string {
  let safe = '', bytes = 0;
  for (const ch of [...name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')].slice(0, 120)) {
    bytes += Buffer.byteLength(ch, 'utf8');
    if (bytes > DEFAULT_STEM_BYTES) break;
    safe += ch;
  }
  safe = safe.replace(/[. ]+$/g, '');
  return !safe || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe) ? 'weftcut-export' : safe;
}
/** A missing entry is safe to report as absent; unreadable entries are not. */
export async function exportPathExists(file: string): Promise<boolean> {
  try { await fs.lstat(file); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; }
}
const isFolder = (dir: string) => fs.stat(dir).then(st => st.isDirectory(), () => false);
/** The folder `dir` or, when it is still to be made, the nearest folder above
 *  it: the one a start's folder check can probe without making anything. */
async function existingFolder(dir: string): Promise<string> {
  while (!await isFolder(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return dir;
}
/** Makes `dir` and the missing folders between it and `above`, the existing
 *  folder over it; answers the undo, which removes them, deepest first,
 *  while they are still empty. */
async function makeFolder(dir: string, above: string): Promise<() => Promise<void>> {
  await fs.mkdir(dir, { recursive: true });
  return async () => {
    for (let d = dir; d !== above && path.dirname(d) !== d; d = path.dirname(d)) await fs.rmdir(d).catch(() => { });
  };
}

/** The renderer's account of a queued admission, kept to the wire shape. */
function exportQueued(value: unknown): NonNullable<ExportJob['queued']> {
  const v = value as { reason?: unknown; holders?: unknown } | undefined;
  const reason = v?.reason === 'busy' || v?.reason === 'pressure' || v?.reason === 'host-pressure' ? v.reason : 'busy';
  const holders = (Array.isArray(v?.holders) ? v.holders : []).slice(0, 16).flatMap((h: Record<string, unknown>) =>
    h && typeof h.kind === 'string' && typeof h.mib === 'number' && typeof h.threads === 'number'
      ? [{ kind: h.kind, ...(typeof h.media_id === 'string' ? { media_id: h.media_id } : {}), mib: h.mib, threads: h.threads }] : []);
  return { reason, holders };
}

/** Every leaf layer an export of `range` reaches: the enabled layers on
 *  enabled tracks whose root-time placement overlaps `range`, entering each
 *  Group through its own window and clock as the renderer's walk does
 *  (`forEachLayerInTime`, which `renderer/render/exportBake.ts` bakes from). */
function forEachExportedLayer(p: Pick<Project, 'compositions' | 'root_id'>, range: { startUs: number; endUs: number }, visit: (layer: Layer) => void): void {
  // Validation refuses a reference cycle, so the walk ends; a Group placed twice
  // is entered once per placement, each through its own window.
  const walk = (compositionId: string, clock: CompositionClock, windowStartUs: number, windowEndUs: number, parentAudio = true) => {
    const tracks = p.compositions[compositionId]?.tracks ?? [];
    const solo = tracks.some(activeTrackSolo);
    for (const track of tracks) {
      if (!track.enabled) continue;
      const audio = parentAudio && trackAudioEnabled(track, solo);
      for (const layer of track.layers) {
        if (!layer.enabled) continue;
        const startUs = Math.max(rootAt(clock, layer.t_start_us), windowStartUs);
        const endUs = Math.min(rootAt(clock, layer.t_end_us), windowEndUs);
        if (startUs >= endUs || endUs <= range.startUs || startUs >= range.endUs) continue;
        if (layer.params.kind === 'CompositionRef') walk(layer.params.composition, enterClock(clock, layer), startUs, endUs, audio);
        else if (audio || layer.params.kind !== 'Audio') visit(layer);
      }
    }
  };
  walk(p.root_id, ROOT_CLOCK, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY);
}

/** The Motifs an export of `range` draws. */
export function exportedMotifIds(p: Pick<Project, 'compositions' | 'root_id'>, range: { startUs: number; endUs: number }): Set<string> {
  const ids = new Set<string>();
  forEachExportedLayer(p, range, layer => { if (layer.params.kind === 'Motif') ids.add(layer.params.motif_id); });
  return ids;
}

/** The media items an export of `range` reads, each with the layers reading
 *  it: with video, the video and image layers it draws; with audio, the Audio
 *  layers the mix hears. The mix's rule (`audible_audio_layers` in
 *  native/src/audio/mix.rs): a muted layer is silent, a muted role is silent,
 *  and while any role is soloed only the soloed roles play. */
export function exportedMedia(p: Pick<Project, 'compositions' | 'root_id' | 'audio_roles'>, range: { startUs: number; endUs: number }, streams: { video: boolean; audio: boolean }): Map<string, string[]> {
  const soloing = Object.values(p.audio_roles).some(r => r.solo);
  const heard = (role: string) => { const r = p.audio_roles[role]; return !r?.muted && (!soloing || r?.solo === true); };
  const used = new Map<string, string[]>();
  forEachExportedLayer(p, range, layer => {
    const q = layer.params;
    if (q.kind !== 'VideoClip' && q.kind !== 'ImageOverlay' && q.kind !== 'Audio') return;
    const reads = q.kind === 'Audio' ? streams.audio && !q.mute && heard(q.role) : streams.video;
    if (reads) used.set(q.media, [...(used.get(q.media) ?? []), layer.id]);
  });
  return used;
}

/** The media the export of `range` reads whose file is missing, or no longer
 *  holds the bytes the item records (ADR 0153), each settled as a reader of
 *  the bytes settles it (`poolFiles.settle`). An export never decodes another
 *  file in its place, a derivative included. */
async function unavailableMedia(h: TsActorHost, settings: ExportSettings, range: { startUs: number; endUs: number }): Promise<FaultOf<'MediaUnavailable'> | null> {
  const files = h.poolFiles;
  if (!files) return null;
  const p = h.actor.snapshot();
  const used = [...exportedMedia(p, range, { video: settings.includeVideo, audio: settings.includeAudio })]
    .flatMap(([id, layerIds]) => { const item = p.media_pool[id]; return item ? [{ item, layerIds }] : []; });
  const states = await Promise.all(used.map(u => files.settle(u.item)));
  const gone = used.flatMap((u, i) => { const state = states[i]!; return state === 'present' ? [] : [{ ...u, state }]; });
  if (!gone.length) return null;
  return {
    error: 'MediaUnavailable',
    media: gone.map(({ item, state }) => ({ media_id: item.id, label: mediaLabel(item), path: item.path_abs, state })),
    layer_ids: gone.flatMap(g => g.layerIds),
  };
}

/** Whether the export of `range` draws anything: any leaf it reaches but an
 *  Audio layer (a clip, a still, text, a colour, a Motif). A video export
 *  that draws nothing would be black from end to end. */
export function drawsAnything(p: Pick<Project, 'compositions' | 'root_id'>, range: { startUs: number; endUs: number }): boolean {
  let drawn = false;
  forEachExportedLayer(p, range, layer => { if (layer.params.kind !== 'Audio') drawn = true; });
  return drawn;
}

/** The project's Motifs that cannot render and that the export of `range`
 *  draws: it would draw nothing where they play (spec § Project Motifs). An
 *  export without video draws none. */
function unrenderableMotifs(h: TsActorHost, settings: ExportSettings, range: { startUs: number; endUs: number }): UnavailableMotif[] {
  if (!settings.includeVideo) return [];
  const unavailable = h.unavailableMotifs?.() ?? [];
  if (!unavailable.length) return [];
  const drawn = exportedMotifIds(h.actor.snapshot(), range);
  return unavailable.filter(m => drawn.has(m.motif_id));
}

/** Suggest only: the UI adopts the name explicitly and publication rechecks it. */
export async function suggestExportName(file: string): Promise<string | null> {
  const { dir, name, ext } = path.parse(file);
  for (let suffix = 1; suffix <= 10_000; suffix++) {
    const candidate = `${name} (${suffix})`;
    if (!await exportPathExists(path.join(dir, `${candidate}${ext}`))) return candidate;
  }
  return null;
}

/** Application-session authority. No transport, React or encoder ownership. */
export class ExportJobs {
  private entries = new Map<string, Entry>();
  private requests = new Map<string, { fingerprint: string; result: Promise<ExportJob> }>();
  private active?: Entry;
  private ready?: { token: string; session: string };
  private idleWaiters = new Set<() => void>();
  private idleListeners = new Set<() => void>();
  private stopping = false;
  private stills = new Map<string, { token: string; resolve: (v: StillsResult) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  constructor(private deps: Deps) { }

  /** `render_frames`: the root at each time, rendered by the export pipeline
   *  in the app window and handed back as JPEGs (one contact sheet with
   *  `sheet`). Never alongside an export; the renderer must have announced the
   *  open project's session. `without: ['effects']` draws them with effects
   *  skipped; export has no such switch. */
  async renderStills(req: { times_us: number[]; width: number; sheet: boolean; without?: ['effects'] }): Promise<StillsResult> {
    const h = this.host();
    if (this.active) throw new ExportJobError('export_active', 'An export is running; render frames after it finishes');
    if (!this.ready || this.ready.session !== this.session(h)) throw new ExportJobError('renderer_unavailable', 'The app window is not ready to render this project yet; retry in a moment');
    const settings = await this.savedSettings(h);
    const id = randomUUID(), token = this.ready.token;
    // The renderer stops at the same deadline: its admission waits have none.
    const timeout_ms = 60_000 + 20_000 * req.times_us.length;
    return new Promise<StillsResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.stills.delete(id);
        reject(new ExportJobError('render_timeout', `Rendering ${req.times_us.length} frame(s) did not finish in time`));
      }, timeout_ms);
      this.stills.set(id, { token, resolve, reject, timer });
      this.deps.send('render_frames:run', { request_id: id, renderer_token: token, ...req, settings, timeout_ms });
    });
  }
  /** The renderer's answer to `render_frames:run`. */
  stillsResult(p: { request_id: string; renderer_token: string; frames?: StillsResult['frames']; sheet?: StillsResult['sheet']; error?: string; fault?: Record<string, unknown> }) {
    const pending = this.stills.get(p.request_id);
    if (!pending || pending.token !== p.renderer_token) return;
    this.stills.delete(p.request_id);
    clearTimeout(pending.timer);
    // A typed refusal (`fault`, e.g. `RendererCannotDraw`) keeps its variant and data.
    if (p.error !== undefined) pending.reject(p.fault?.error === 'RendererCannotDraw' ? new ExportJobError('renderer_cannot_draw', p.error, p.fault) : new ExportJobError('render_failed', p.error));
    else pending.resolve({ frames: p.frames ?? [], ...(p.sheet ? { sheet: p.sheet } : {}) });
  }
  isActive() { return !!this.active; }
  /** Hears each end of the active export, when edits are taken again;
   *  answers the unsubscribe. */
  onIdle(listener: () => void): () => void {
    this.idleListeners.add(listener);
    return () => { this.idleListeners.delete(listener); };
  }
  assertWritable() {
    if (this.active) throw new ExportJobError('export_busy', 'An export is active; finish or discard it before editing or switching projects', this.status());
  }
  private host() {
    const h = this.deps.host();
    if (!h?.openedProject()) throw new ExportJobError('no_project_open', 'Open a project before exporting');
    if (h.projectOperationPending?.()) throw new ExportJobError('project_busy', 'Wait for the project operation to finish');
    return h;
  }
  private session(h: TsActorHost) { return `${h.openedProject()!.dir}\n${h.actor.snapshot().root_id}\n${this.deps.generation?.() ?? 0}`; }
  rendererSession() { const h = this.host(); return { root_id: h.actor.snapshot().root_id, generation: this.deps.generation?.() ?? 0 }; }
  forgetRenderer() { this.ready = undefined; }
  workspaceSettled() {
    // Close also settles a workspace transition, but its renderer may not have
    // unmounted yet. Only invite a readiness handshake for an open project.
    if (this.deps.host()?.openedProject()) this.deps.send('export:session_ready', {});
  }
  private composition(h: TsActorHost) {
    const c = rootComposition(h.actor.snapshot());
    return { width: c.width, height: c.height, fps_num: c.fps.num, fps_den: c.fps.den, duration_us: c.duration_us };
  }
  private preset(id: unknown): ExportPreset | undefined {
    if (id === undefined) return undefined;
    if (typeof id !== 'string' || !id.trim()) throw new ExportValidationError('preset_id must be a nonempty string');
    const preset = exportPresetLibrary(this.deps.exportPreferences?.() ?? {}).find(p => p.id === id);
    if (!preset) throw new ExportJobError('preset_not_found', `Unknown export preset ${id}; list_export_presets lists the ids`);
    return structuredClone(preset);
  }
  private async savedSettings(h: TsActorHost, preset?: ExportPreset) {
    const saved = await h.handleInvoke('export_settings_get', {}) as Partial<ExportSettings> | null;
    const current = initialExportSettings(saved, this.deps.exportPreferences?.() ?? {}, this.composition(h));
    return preset ? applyExportPreset(preset, this.composition(h), current) : current;
  }
  async options(presetId?: unknown) {
    const h = this.host();
    const options = resolveExportOptions(await this.savedSettings(h, this.preset(presetId)), this.composition(h), snapFrameRound);
    return exportWire({
      ...options, default_output_path: path.join(h.openedProject()!.dir, 'output', `${exportBasename(h.actor.snapshot().metadata.name)}.${options.extension}`),
      compatibility: EXPORT_COMPATIBILITY, range_unit: 'microseconds', range_end: 'exclusive', experimental_10bit_requires_opt_in: true
    }, true);
  }
  status(id?: string): ExportJob | null {
    const j = id ? this.entries.get(id) : this.active;
    if (id && !j) throw new ExportJobError('job_not_found', `Unknown export job ${id}`);
    return j ? structuredClone({ ...j.view, can_cancel: !exportTerminal(j.view.state), can_retry: j.view.state === 'awaiting_retry' && !j.cancelling }) : null;
  }
  /** The active job, else the most recently started one, else null —
   *  `get_export_status` without a `job_id`, so a job that just finished is
   *  still the one an agent polling "the current job" reads. */
  latest(): ExportJob | null {
    const j = this.active ?? [...this.entries.values()].pop();
    return j ? this.status(j.view.job_id) : null;
  }
  private changeWaiters = new Set<() => void>();
  private notify(j: Entry) {
    this.deps.send('export:status', this.status(j.view.job_id));
    for (const wake of [...this.changeWaiters]) wake();
  }
  /** `get_export_status { wait_s }`: resolves once job `id` (else the one
   *  `latest()` names) leaves the state it was in at the call, when it is
   *  terminal already, or after `ms`. Progress inside a state wakes nothing.
   *  An unknown `id` throws `job_not_found` before any wait. */
  waitForStateChange(id: string | undefined, ms: number): Promise<void> {
    const read = () => (id ? this.status(id) : this.latest());
    const first = read();
    if (!first || exportTerminal(first.state) || ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); this.changeWaiters.delete(check); resolve(); };
      const check = () => {
        const now = read();
        if (!now || now.job_id !== first.job_id || now.state !== first.state) done();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      this.changeWaiters.add(check);
    });
  }
  start(args: Record<string, unknown>, agent = true): Promise<ExportJob> {
    const fingerprint = canonical({ args, agent });
    const key = args.request_id;
    if (key !== undefined && (typeof key !== 'string' || !key.trim() || key.length > 200)) return Promise.reject(new ExportValidationError('request_id must be a nonempty string of at most 200 characters'));
    if (typeof key === 'string') {
      const existing = this.requests.get(key);
      if (existing) return existing.fingerprint === fingerprint ? existing.result.then(j => this.status(j.job_id)!)
        : Promise.reject(new ExportJobError('request_id_conflict', 'request_id was already used with different arguments'));
    }
    const result = this.admit(args, agent);
    if (typeof key === 'string') {
      this.requests.set(key, { fingerprint, result });
      // A refused admission is not a recorded export intent.
      void result.catch(() => { if (this.requests.get(key)?.result === result) this.requests.delete(key); });
    }
    return result;
  }
  private async admit(a: Record<string, unknown>, agent: boolean): Promise<ExportJob> {
    if (this.stopping) throw new ExportJobError('app_closing', 'The application is closing');
    this.assertWritable();
    const h = this.host();
    const allowed = ['request_id', 'output_path', 'on_conflict', 'settings', 'range', 'allow_experimental_10bit', 'preset_id', 'from_job_id'];
    const unknown = Object.keys(a).filter(k => !allowed.includes(k));
    if (unknown.length) throw new ExportValidationError(`start_export does not take ${unknown.join(', ')}; it takes ${allowed.join(', ')}`);
    if (a.on_conflict !== undefined && !['rename', 'fail', ...(!agent ? ['overwrite'] : [])].includes(String(a.on_conflict))) throw new ExportValidationError('Invalid on_conflict policy');
    if (a.allow_experimental_10bit !== undefined && typeof a.allow_experimental_10bit !== 'boolean') throw new ExportValidationError('allow_experimental_10bit must be boolean');
    if (agent) {
      const checkWireKeys = (value: unknown): void => {
        if (value && typeof value === 'object') for (const [key, nested] of Object.entries(value)) {
          if (/[A-Z]/.test(key)) throw new ExportValidationError('MCP export fields must use snake_case');
          checkWireKeys(nested);
        }
      };
      checkWireKeys(a.settings); checkWireKeys(a.range);
      if (a.range !== undefined && a.range !== null && typeof a.range === 'object') {
        const extra = Object.keys(a.range).filter(k => k !== 't_start_us' && k !== 't_end_us');
        if (extra.length) throw new ExportValidationError(`range does not take ${extra.join(', ')}; it takes t_start_us and t_end_us, timeline µs`);
      }
    }
    // Snapshot the selected recipe before any await; edits cannot change an admitted job.
    const preset = this.preset(a.preset_id);
    const from = this.rerunOf(h, a, agent);
    const policy = (a.on_conflict ?? from?.policy ?? (agent ? 'rename' : 'fail')) as Entry['policy'];
    // Both entry points pass the same gate. An agent's runs BEFORE a job
    // exists, so a request that cannot run is refused as the call's answer
    // rather than reported as a job that failed in preparation. The UI's job
    // is reserved first and fails in view, as its panel expects.
    const session = this.session(h);
    const planned = agent ? await this.gate(h, preset, a, agent, policy, from) : undefined;
    if (planned) {
      // The gate awaited: whatever started or switched meanwhile wins, and
      // the refused request leaves no staging file behind.
      try {
        if (this.stopping) throw new ExportJobError('app_closing', 'The application is closing');
        this.assertWritable();
        if (this.session(this.host()) !== session) throw new ExportJobError('project_busy', 'The project changed while the export was being prepared; start it again');
      } catch (e) {
        if (planned.staging) await fs.rm(planned.staging, { force: true }).catch(() => { });
        throw e;
      }
    }
    // Reserve synchronously from here (a UI job before reading defaults or
    // touching the filesystem).
    const j: Entry = {
      view: { job_id: randomUUID(), state: 'preparing', output_path: '', filename: '', agent, settings: {} as ExportJob['settings'], range: { startUs: 0, endUs: 0 } },
      staging: '', video: '', audio: '', policy, session, dispatched: false, cancelling: false, published: false, preparation: Promise.resolve()
    };
    this.active = j; this.entries.set(j.view.job_id, j);
    // The job names what it exports as soon as the request resolves, so a UI
    // job the gate refuses still shows its settings and file.
    const adopt = ({ resolved, destination, allow10 }: Requested) => {
      Object.assign(j.view, { settings: resolved.settings, range: resolved.range });
      j.rerun = { destination, allow10 };
      j.video = path.join(os.tmpdir(), `weftcut-export-${j.view.job_id}-video.${['prores', 'dnxhr'].includes(resolved.settings.codec) ? 'mov' : 'mp4'}`);
      j.audio = path.join(os.tmpdir(), `weftcut-export-${j.view.job_id}-audio.${resolved.settings.audio.codec === 'opus' ? 'mka' : 'm4a'}`);
      j.view.output_path = destination; j.view.filename = path.basename(destination);
    };
    j.preparation = (async () => {
      if (planned) adopt(planned);
      j.staging = (planned ?? await this.gate(h, preset, a, agent, policy, from, adopt)).staging;
      await this.deps.native('export_begin', {});
      j.prepared = true;
    })();
    try {
      await j.preparation;
      if (j.cancelling) await this.finish(j, 'cancelled');
      else {
        this.notify(j);
        if (!this.dispatch(j)) {
          j.view.phase = 'waiting_for_renderer'; this.notify(j);
          j.timer = setTimeout(() => { void this.finish(j, 'failed', { error: 'RendererUnavailable', detail: 'the export renderer did not become ready' }).catch(() => { }); }, this.deps.readyTimeoutMs ?? 30_000);
          j.timer.unref?.();
        }
      }
    } catch (e) {
      // A typed refusal keeps its kind on the job, as a renderer's fault does:
      // the UI names what was refused from it. Any other refusal of a UI job
      // keeps its service code, its words as the detail.
      const message = e instanceof Error ? e.message : String(e);
      const faults = e instanceof ExportJobError ? faultsOf(e.data) : [];
      await this.finish(j, 'failed', faults.length ? faults : { error: 'ExportFailed', detail: message }, e instanceof ExportJobError ? e.code : e instanceof ExportValidationError ? 'invalid_params' : 'output_unavailable');
    }
    return this.status(j.view.job_id)!;
  }
  /** The finished job `from_job_id` names (ADR 0192 §2): one of this
   *  project's whose plan resolved. A job still running is the active one,
   *  which `assertWritable` has refused already. An agent's rerun is a new
   *  intent, so it carries a new `request_id`; MCP never overwrites, so a UI
   *  job's `overwrite` reruns as `fail`. */
  private rerunOf(h: TsActorHost, a: Record<string, unknown>, agent: boolean): RerunBase | undefined {
    const id = a.from_job_id;
    if (id === undefined) return undefined;
    if (typeof id !== 'string' || !id) throw new ExportValidationError('from_job_id must be a nonempty string');
    if (agent && a.request_id === undefined) throw new ExportValidationError('from_job_id needs a new request_id: a rerun is a new export');
    const j = this.entries.get(id);
    if (!j) throw new ExportJobError('job_not_found', `Unknown export job ${id}`);
    // The session's last line is the workspace generation, new at every open;
    // a job from an earlier open of this project still names its paths.
    const project = (s: string) => s.slice(0, s.lastIndexOf('\n'));
    if (project(j.session) !== project(this.session(h))) throw new ExportValidationError(`Export job ${id} exported another project; start this one without from_job_id`);
    if (!j.rerun) throw new ExportValidationError(`Export job ${id} stopped before its settings were resolved, so there is nothing to rerun; start without from_job_id`);
    return { settings: structuredClone(j.view.settings), range: { ...j.view.range }, destination: j.rerun.destination,
      policy: agent && j.policy === 'overwrite' ? 'fail' : j.policy, allow10: j.rerun.allow10 };
  }
  /** The gate every start passes, the UI's and an agent's (ADR 0192 §3).
   *  First the request (`request`), whose errors refuse alone. Then the
   *  faults that are cheap to find, collected and refused together so one
   *  round fixes them all, in this order: nothing drawn (`NoMaterial`), a
   *  Motif that cannot render, a media file missing or changed, and
   *  publication's folder check
   *  (`DestinationRefused`, `DiskFull`). Heavier faults (encoder, decode,
   *  Motif frames, audio effects, memory) stay with the running export,
   *  which names them by kind. A refusal leaves nothing behind: no staging
   *  file, and no folder; one still to be made is checked through the
   *  nearest folder above it and made only once the gate passed. `seen`
   *  hears the request once it resolved, whatever the gate then finds. */
  private async gate(h: TsActorHost, preset: ExportPreset | undefined, a: Record<string, unknown>, agent: boolean, policy: Entry['policy'], from?: RerunBase, seen?: (r: Requested) => void): Promise<Gated> {
    const requested = await this.request(h, preset, a, agent, policy, from);
    seen?.(requested);
    const { resolved, destination, allow10 } = requested;
    const p = h.actor.snapshot();
    const faults: ExportFault[] = [];
    if (resolved.settings.includeVideo && !drawsAnything(p, resolved.range))
      faults.push({ error: 'NoMaterial', stream: 'video', range: { t_start_us: resolved.range.startUs, t_end_us: resolved.range.endUs } });
    const motifs = unrenderableMotifs(h, resolved.settings, resolved.range);
    if (motifs.length) faults.push({ error: 'MotifUnavailable', motif_ids: motifs.map(m => m.motif_id), motifs });
    const media = await unavailableMedia(h, resolved.settings, resolved.range);
    if (media) faults.push(media);
    // The folder check: in the folder itself, whose staging file the export
    // then keeps, or through the folder above one still to be made.
    const folder = path.dirname(destination);
    const probed = await existingFolder(folder);
    const inPlace = probed === folder;
    let staging: string | undefined;
    // A refusal the folder check leads has the folder check's job code.
    let code: string | undefined;
    try {
      const staged = await this.stage(inPlace ? destination : path.join(probed, path.basename(destination)));
      if (inPlace) staging = staged; else if (staged) await fs.rm(staged, { force: true });
    } catch (e) {
      const [fault] = e instanceof ExportJobError ? faultsOf(e.data) : [];
      // A check that failed without a kind refuses alone (`OutputUnavailable`).
      if (!fault) throw e;
      if (!faults.length) code = (e as ExportJobError).code;
      // Checked above its folder, the refusal still names the user's file.
      faults.push(fault.error === 'DestinationRefused' && !inPlace ? { ...fault, path: destination } : fault);
    }
    if (faults.length) {
      if (staging) await fs.rm(staging, { force: true }).catch(() => { });
      throw exportFaultError(faults, code);
    }
    if (inPlace) return { resolved, destination, allow10, staging: staging! };
    const unmake = await makeFolder(folder, probed);
    try {
      return { resolved, destination, allow10, staging: await this.stage(destination) };
    } catch (e) {
      await unmake();
      throw e;
    }
  }
  /** A start request as it reads, before anything about the project or the
   *  disk is judged: settings validated; the destination absolute, its
   *  extension the one the settings write (`get_export_options`), its name
   *  one a file system holds, and no file there under `on_conflict: fail`.
   *  An agent's folder must exist, unless it is the project's own output/;
   *  the UI's is made, as the default path's is. A rerun starts from
   *  `from`'s settings, range and path in place of the saved settings and
   *  defaults. Writes nothing. */
  private async request(h: TsActorHost, preset: ExportPreset | undefined, a: Record<string, unknown>, agent: boolean, policy: Entry['policy'], from?: RerunBase) {
    const base = !from ? await this.savedSettings(h, preset) : preset ? applyExportPreset(preset, this.composition(h), from.settings) : from.settings;
    const range = a.range === undefined ? from?.range : agent ? exportWire(a.range, false) : a.range;
    const allow10 = !agent || a.allow_experimental_10bit === true || !!from?.allow10;
    const resolved = resolveExportRequest(base, agent ? exportWire(a.settings, false) : a.settings,
      this.composition(h), range as ExportJob['range'] | undefined, allow10, snapFrameRound);
    let destination: string;
    const own = path.join(h.openedProject()!.dir, 'output');
    const requested = a.output_path ?? from?.destination;
    if (requested === undefined) destination = path.join(own, `${exportBasename(h.actor.snapshot().metadata.name)}.${resolved.extension}`);
    else {
      if (typeof requested !== 'string' || !path.isAbsolute(requested)) throw new ExportValidationError(`output_path must be an absolute file path, got ${JSON.stringify(requested)}`);
      destination = path.resolve(requested);
      // The UI's picker refuses it first; this covers an agent's output_path.
      if (insideInstallFolder(this.deps.installFolder ?? null, destination)) throw new ExportValidationError(installFolderRefusal(destination, this.deps.installFolder!));
      const parent = path.dirname(destination);
      // The project's own output/ is the default path's folder: made on demand,
      // and only it (never a folder above it).
      if (agent && !await isFolder(parent) && (path.relative(own, parent) !== '' || await exportPathExists(parent)))
        throw new ExportJobError('output_parent_missing', `${parent} is not an existing folder; an export is written only into a folder that already exists`, { path: parent });
    }
    if (path.extname(destination).toLowerCase() !== `.${resolved.extension}`) throw new ExportValidationError(`output_path must end in .${resolved.extension}, the extension these settings write (get_export_options reports it); got ${path.basename(destination)}`);
    const nameIssue = exportNameIssue(path.basename(destination), policy);
    if (nameIssue) throw new ExportValidationError(nameIssue);
    if (policy === 'fail' && await exportPathExists(destination)) throw new ExportJobError('output_conflict', `${destination} already exists and on_conflict is fail; nothing is overwritten`, { path: destination });
    return { resolved, destination, allow10 };
  }
  /** Publication's probe of the destination's folder (`export/publication.rs`
   *  `prepare`): it refuses a folder the app cannot write or publish into
   *  without overwriting, or one on a nearly full disk, naming the folder,
   *  and otherwise leaves the staging file the render writes. */
  private stage(destination: string): Promise<string> {
    return this.deps.native('export_prepare_output', { output: destination }).then(staging => staging as string, (e: unknown) => {
      const fault = decodeExportFault(e);
      if (fault.error === 'ExportFailed') throw new ExportJobError('output_unavailable', e instanceof Error ? e.message : String(e));
      throw new ExportJobError('output_unavailable', faultMessage(fault), { ...fault, options: faultOptions(fault) });
    });
  }
  rendererReady(token: string, rootId: string, generation = 0) {
    const h = this.host();
    if (h.actor.snapshot().root_id !== rootId || generation !== (this.deps.generation?.() ?? 0)) throw new ExportJobError('stale_renderer', 'Renderer belongs to another project session');
    this.ready = { token, session: this.session(h) };
    if (this.active) this.dispatch(this.active);
  }
  private dispatch(j: Entry) {
    if (!j.prepared || j.dispatched || j.cancelling || !this.ready || this.ready.session !== j.session) return false;
    clearTimeout(j.timer); j.dispatched = true; j.renderer = this.ready.token; j.view.phase = 'preparing';
    const request: ExportRun = { ...j.view, staging_path: j.staging, encoded_video_path: j.video, encoded_audio_path: j.audio, renderer_token: j.renderer };
    this.deps.send('export:run', request); return true;
  }
  private owned(id: string, token: string) {
    const j = this.entries.get(id);
    if (!j || j !== this.active || j.renderer !== token) throw new ExportJobError('stale_renderer', 'Export renderer or job is no longer current');
    return j;
  }
  /** The renderer's report on its job. A failure arrives as `fault` (its kind
   *  and subjects) and `code` when its failure point names one; never as words. */
  async update(id: string, token: string, update: Partial<Omit<ExportJob, 'error' | 'encoder'>> & { fault?: unknown; code?: string; encoder?: unknown }) {
    const j = this.owned(id, token);
    if (isFaultEncoder(update.encoder)) {
      const { engine, name, hardware } = update.encoder;
      j.view.encoder = { engine, name, hardware };
      if (!update.state) this.notify(j);
    }
    if (typeof update.progress === 'number' && Number.isFinite(update.progress)) j.view.progress = Math.max(0, Math.min(1, update.progress));
    if (typeof update.duration_us === 'number') j.view.duration_us = update.duration_us;
    if (update.state && exportTerminal(update.state)) {
      if (update.state === 'completed' && !j.published) throw new ExportJobError('invalid_state', 'Export cannot complete before publication');
      // A cancel wins over whatever the renderer reports after it, failure included.
      const state = j.published ? 'completed' : j.cancelling ? 'cancelled' : update.state;
      if (state === 'failed') await this.finish(j, state, rendererFault(update.fault), update.code);
      else await this.finish(j, state);
    } else if (!j.cancelling && update.state && ['queued', 'preparing', 'rendering', 'finalizing', 'awaiting_retry'].includes(update.state)) {
      j.view.state = update.state;
      if (update.state === 'awaiting_retry') recordError(j.view, update.code ?? 'finalization_failed', rendererFault(update.fault), { awaiting_retry_job_id: j.view.job_id });
      else delete j.view.error;
      if (update.state === 'queued') j.view.queued = exportQueued(update.queued); else delete j.view.queued;
      j.view.phase = update.phase && ['sink', 'audio', 'mux'].includes(update.phase) ? update.phase : update.state;
      this.notify(j);
    }
    return this.status(id);
  }
  async publish(id: string, token: string): Promise<string> {
    const j = this.owned(id, token);
    if (j.published) return j.view.output_path;
    if (j.cancelling) throw new ExportJobError('cancelled', 'Export cancelled');
    if (j.publishing) return j.publishing;
    j.publishing = this.deps.native('export_publish_output', { staging: j.staging, output: j.view.output_path, policy: j.policy }).then(actual => {
      j.published = true; j.view.output_path = String(actual); j.view.filename = path.basename(String(actual)); return String(actual);
    });
    try { return await j.publishing; } finally { j.publishing = undefined; }
  }
  async cancel(id: string, by: ExportCanceller) {
    const j = this.entries.get(id);
    if (!j) throw new ExportJobError('job_not_found', `Unknown export job ${id}`);
    if (exportTerminal(j.view.state)) return this.status(id);
    j.view.cancelled_by ??= by;
    j.cancelling = true; j.view.phase = 'cancelling'; clearTimeout(j.timer); this.notify(j);
    await j.preparation.catch(() => { });
    // Publication is the commit point; settle it before deciding cancellation.
    await j.publishing?.catch(() => { });
    if (!j.published) await this.stopNative(j);
    if (j.dispatched) this.deps.send('export:cancel', { job_id: id, renderer_token: j.renderer });
    else await this.finish(j, 'cancelled');
    return this.status(id);
  }
  async retry(id: string, filename?: string) {
    const j = this.entries.get(id);
    if (!j || j !== this.active || j.view.state !== 'awaiting_retry' || j.cancelling) throw new ExportJobError('not_retryable', 'Export is not awaiting retry');
    if (filename !== undefined) {
      const nameIssue = filename ? exportNameIssue(filename, j.policy === 'overwrite' ? 'fail' : j.policy) : null;
      if (nameIssue) throw new ExportValidationError(nameIssue);
      if (!filename || exportBasename(filename) !== filename || path.basename(filename) !== filename || path.extname(filename).toLowerCase() !== path.extname(j.view.output_path).toLowerCase()) throw new ExportValidationError('filename must be a valid basename with the same extension');
      if (filename !== j.view.filename) {
        j.view.output_path = path.join(path.dirname(j.view.output_path), filename); j.view.filename = filename;
        if (j.policy === 'overwrite') j.policy = 'fail';
        if (j.rerun) j.rerun.destination = j.view.output_path;
      }
    }
    j.view.state = 'finalizing'; j.view.phase = 'finalizing'; delete j.view.error; this.notify(j);
    this.deps.send('export:retry', { job_id: id, renderer_token: j.renderer });
    return this.status(id);
  }
  /** One native stop per job, shared by cancel and finish: the renderer can
   *  settle while cancel's stop is still running, and the job must not release
   *  admission before that stop has ended (its last step reclaims a sink a
   *  racing start spawned). */
  private stopNative(j: Entry) {
    return j.stopping ??= this.deps.native('export_cancel', {}).catch(error => { j.stopping = undefined; throw error; });
  }
  private async finish(j: Entry, state: 'completed' | 'failed' | 'cancelled', fault?: ExportFault | readonly ExportFault[], code?: string) {
    if (j.finishing) return j.finishing;
    j.finishing = (async () => {
      clearTimeout(j.timer);
      j.cancelling = true;
      if (!j.published) await this.stopNative(j);
      await this.removeIntermediates(j);
      if (j.abandoned) return;
      j.view.state = j.published ? 'completed' : state;
      j.view.phase = j.view.state;
      if (fault && !j.published) recordError(j.view, code ?? faultJobCode(Array.isArray(fault) ? fault[0]! : fault as ExportFault), fault);
      else delete j.view.error;
      this.release(j);
      this.notify(j);
    })().catch(error => {
      if (j.abandoned) return;
      j.finishing = undefined;
      j.view.phase = 'cleanup_failed';
      recordError(j.view, 'cleanup_failed', { error: 'ExportFailed', detail: `removing the export's intermediate files: ${String(error)}` });
      this.notify(j);
      throw error;
    });
    return j.finishing;
  }
  private removeIntermediates(j: Entry) {
    return Promise.all([j.staging, j.video, j.audio].filter(Boolean).map(file => fs.rm(file, { force: true })));
  }
  /** Edits are taken again: wake whoever waits for the end of `j`. */
  private release(j: Entry) {
    if (this.active !== j) return;
    this.active = undefined; this.idleWaiters.forEach(resolve => resolve()); this.idleWaiters.clear();
    for (const listener of [...this.idleListeners]) { try { listener(); } catch (error) { console.warn('[exportJobs] idle listener failed', error); } }
  }
  async rendererGone(token?: string) {
    if (token && this.ready?.token !== token) return;
    this.ready = undefined;
    const j = this.active;
    if (!j) return;
    await this.cancel(j.view.job_id, { kind: 'app' });
    await this.finish(j, 'failed', { error: 'RendererUnavailable', detail: 'the export renderer disconnected' });
  }
  /** A confirmed quit: refuse new exports and end the active one through its
   *  normal cancel. A cancel that has not settled within the quit bound, or
   *  that fails, does not hold the quit: the job is abandoned (`abandon`).
   *  Never rejects, so the quit always goes on. */
  async drainForQuit() {
    this.stopping = true;
    const j = this.active;
    if (!j) return;
    const drained = new Promise<void>(resolve => this.idleWaiters.add(resolve));
    const settled = await within(this.cancel(j.view.job_id, { kind: 'app' }).then(() => drained), QUIT_EXPORT_DRAIN_MS)
      .catch(error => { console.warn('[exportJobs] cancel for quit failed', error); return false; });
    if (!settled && this.active === j) await this.abandon(j);
  }
  /** Ends `j` without its cancel: what never returned (a renderer stage that
   *  never reports, a native stage that never drops) is left to the process
   *  exit, whose guard stops ffmpeg children (ADR 0155). The job reads as
   *  cancelled by the app (completed only once published) and removing its
   *  intermediates is tried, within the same bound; a file a stuck stage still
   *  holds open can stay. The staging file carries a `.weftcut-export-*` name
   *  beside the destination (`export/publication.rs`), so even one left
   *  behind never reads as a finished export. */
  private async abandon(j: Entry) {
    j.abandoned = true; j.cancelling = true; clearTimeout(j.timer);
    j.view.cancelled_by ??= { kind: 'app' };
    j.view.state = j.published ? 'completed' : 'cancelled';
    j.view.phase = j.view.state;
    delete j.view.error;
    this.release(j);
    this.notify(j);
    await within(this.removeIntermediates(j), QUIT_EXPORT_DRAIN_MS)
      .catch(error => { console.warn('[exportJobs] removing an abandoned export\'s files failed', error); });
  }
}

/** A refusal before a job exists that carries its export faults, the first
 *  flat and, with several, all of them under `faults`: the agent's words and
 *  options come from the kinds (`exportRefusal`). `code`, the job's code,
 *  is the first kind's unless the failure point names its own. */
export function exportFaultError(fault: ExportFault | readonly ExportFault[], code?: string): ExportJobError {
  const faults: readonly ExportFault[] = Array.isArray(fault) ? fault : [fault as ExportFault];
  return new ExportJobError(code ?? faultJobCode(faults[0]!), faultsMessage(faults), faultsData(faults));
}

/** The renderer's fault as main trusts it: a kind it knows, else
 *  `ExportFailed` keeping whatever words came with it. */
function rendererFault(value: unknown): ExportFault {
  if (isExportFault(value)) return value;
  return { error: 'ExportFailed', detail: typeof value === 'string' ? value : 'the export renderer reported a failure without its kind' };
}

/** An encoder as the renderer reports it, kept to the wire shape. */
function isFaultEncoder(value: unknown): value is FaultEncoder {
  const v = value as Partial<FaultEncoder> | null;
  return !!v && (v.engine === 'native' || v.engine === 'webcodecs')
    && (v.name === null || typeof v.name === 'string') && (v.hardware === null || typeof v.hardware === 'boolean');
}

const IPC_PREFIX = /Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/g;

/** The one writer of a job record's `error`: the agent's English message and
 *  options from the kind (from each kind, for the faults a start gate
 *  refused together: `faultsData`), the lower layer's words as `detail`
 *  without Electron's IPC wrapper. An `ExportFailed` or resource kind whose
 *  detail a family of `describeFault` reads is completed from it once:
 *  admission text gives the resource data, a full disk becomes `DiskFull`. */
export function recordError(view: ExportJob, code: string, raw: ExportFault | readonly ExportFault[], ctx: { awaiting_retry_job_id?: string } = {}): void {
  const faults = (Array.isArray(raw) ? raw : [raw as ExportFault]).map(recorded);
  // The record is the job's own, so its options may name it (`from_job_id`).
  const at = { job_id: view.job_id, ...ctx };
  view.error = { ...faultsData(faults, at), code, message: faultsMessage(faults, at) };
}

/** `raw` as a record keeps it: its detail without the IPC wrapper, and its
 *  kind completed from that detail where `describeFault` reads one. */
function recorded(raw: ExportFault): ExportFault {
  let fault: ExportFault = raw.detail === undefined ? raw : { ...raw, detail: raw.detail.replace(IPC_PREFIX, '') };
  if (fault.detail && (fault.error === 'ExportFailed' || fault.error === 'ResourceBusy' || fault.error === 'ResourceBudget')) {
    const read = describeFault(fault.detail);
    if (read.error === 'ResourceBusy' || read.error === 'ResourceBudget') fault = { ...(fault.error === read.error ? fault : {}), ...read.data, error: read.error, detail: fault.detail } as ExportFault;
    else if (read.error === 'DiskFull' && fault.error === 'ExportFailed') {
      const at = typeof read.data?.path === 'string' ? read.data.path : null;
      fault = { error: 'DiskFull', path: at, volume: at === null ? null : isInside(at, os.tmpdir()) ? 'temp' : 'destination', free_bytes: null, detail: fault.detail };
    }
  }
  return fault;
}

const isInside = (file: string, dir: string) => { const rel = path.relative(dir, file); return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel); };

/** Whether `work` settled within `ms`; its rejection, if first, rejects. */
function within(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); });
  return Promise.race([work.then(() => true), bound]).finally(() => clearTimeout(timer));
}
