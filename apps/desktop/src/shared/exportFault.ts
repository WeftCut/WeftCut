// apps/desktop/src/shared/exportFault.ts
//
// The closed set of reasons an export fails (ADR 0192). The renderer and main
// name a failure by its kind and its subjects; the words come from here: the
// agent's English sentence (`faultMessage`), its next calls (`faultOptions`,
// the error model's `options[]`) and the panel's localized sentence
// (`faultDetail`). Main's `recordError` (`main/exportJobs.ts`) is the one
// writer of a job record's `error`.
import type { TFunction } from 'i18next'
import { FFMPEG_STALLED } from './ffmpeg-stall'
import type { MotifErrorCode } from './motifs/errors'
import type { UnavailableMotif } from './motifs/projectMotifs'
import { RESOURCE_CAPACITY_EXCEEDED, type ResourceHolder } from './resource-policy'
import { resourceFailureReason } from './export-resources'
import { getAudioEffect } from './audioEffects/catalog'

/** A media item a fault names: its id, the label the UI shows, its file. */
export interface FaultMedia { media_id: string; label: string; path: string | null }
/** The encoder a fault names. `name` and `hardware` are null until the sink
 *  reports the adapter it chose; WebCodecs never says whether it is hardware. */
export interface FaultEncoder { engine: 'native' | 'webcodecs'; name: string | null; hardware: boolean | null }
export type FaultRange = { t_start_us: number; t_end_us: number }

/** Each variant's data, flat and in snake_case, as `ExportJob.error` carries it.
 *  `detail` on any variant is the lower layer's own words (an io error,
 *  ffmpeg's text): for reading, never for branching. */
export type ExportFault = { detail?: string } & (
  | { error: 'NoMaterial'; stream: 'video' | 'audio'; range: FaultRange }
  | { error: 'RendererCannotDraw'; renderer: string; missing: Array<'effects' | 'crop' | 'transitions'>; layer_ids: string[]; needs: string }
  | { error: 'RendererUnavailable' }
  | { error: 'EncoderUnavailable'; engine: 'native' | 'webcodecs' | null; codec: string; bit_depth: number;
      /** The setting that has a path on this host, when one does. */
      option?: 'encoder_engine'; renderer?: string; needs?: string;
      /** The native registry's refusal: the export's `hw_accel` and every
       *  adapter it tried, with ffmpeg's own words for why it could not encode as
       *  that attempt's `detail` (for reading, like the fault's). */
      acceleration?: 'auto' | 'software'; attempts?: Array<{ adapter: string; detail: string }> }
  | { error: 'EncoderFailed'; stream: 'video' | 'audio' | null; encoder: FaultEncoder | null; codec: string | null; bit_depth: number | null;
      width: number | null; height: number | null; stage: 'start' | 'encode' | 'finish' | 'stalled'; frames_sent: number | null }
  | { error: 'MotifUnavailable'; motif_ids: string[]; motifs: UnavailableMotif[] }
  /** `t_us` is the root timeline's time of the frame that failed. */
  | { error: 'MotifFrameFailed'; motif_id: string; layer_id: string; t_us: number; cause: MotifErrorCode }
  | { error: 'MediaUnavailable'; media: Array<FaultMedia & { state: 'missing' | 'changed' }>; layer_ids: string[] }
  /** Every item that failed at `stage`: a readiness gate reports them together. */
  | { error: 'MediaUnreadable'; media: FaultMedia[]; stage: 'probe' | 'proxy' | 'conform' | 'decode' }
  /** Every clip whose effect chain failed; `effect_id` and `effect_kind` are
   *  null when the chain as a whole failed, `cause: 'conform'` when its source
   *  audio could not be read. `label` is the clip's name. */
  | { error: 'AudioEffectFailed'; failures: Array<{ layer_id: string; label: string; effect_id: string | null; effect_kind: string | null; cause: 'conform' | 'bake' }> }
  | { error: 'DestinationRefused'; path: string; reason: 'permission' | 'no_atomic_publish' | 'name_too_long' | 'not_a_folder'; limit_bytes?: number }
  /** `path` is on the full volume: the file a write failed on, or the folder
   *  a failed ffmpeg child wrote into. */
  | { error: 'DiskFull'; path: string | null; volume: 'temp' | 'destination' | null; free_bytes: number | null }
  /** The data past `reason` is filled in by main from `detail` (`recordError`). */
  | { error: 'ResourceBusy'; reason: 'busy' | 'pressure' | 'host-pressure'; requested_mib?: number | null; available_mib?: number | null; budget_mib?: number | null; holders?: ResourceHolder[]; retry_after_s?: number }
  /** `plan_reduced`: the export's plan admission refused it with its buffering
   *  already at the least, so no smaller plan exists. Absent when one claim
   *  was over the allowance. `host`: no rung admitted it (ADR 0206), so
   *  `allowed_mib` is the memory this computer could spare for it alone and
   *  no setting raises it. */
  | { error: 'ResourceBudget'; needed_mib?: number; allowed_mib?: number; setting?: string; memory_target_mib?: number; retry_after_s?: null; plan_reduced?: true; host?: true }
  | { error: 'ExportFailed' }
)
export type ExportFaultKind = ExportFault['error']
export type FaultOf<K extends ExportFaultKind> = Extract<ExportFault, { error: K }>

/** One way out, in the error model's `options[]`. A `call` names an MCP tool:
 *  `args` are values to send as they are, `change` the argument paths the
 *  agent chooses new values for, `layer_ids` the clips to make it once each
 *  for. Every option is also said in the message. */
export type FaultOption =
  | { action: 'call'; tool: string; args?: Record<string, unknown>; change?: string[]; layer_ids?: string[] }
  | { action: 'read'; resource: string }
  | { action: 'wait'; retry_after_s: number }
  | { action: 'ask_user'; about: string }
  /** Reusing a `request_id` answers with the same failed job. */
  | { action: 'new_request_id'; tool: 'start_export' }

/** The job the fault is recorded on (`job_id`, which a rerun names as
 *  `from_job_id`), and whether it waits for its finishing to be retried. A
 *  refusal before a job exists has neither. */
export interface FaultContext { job_id?: string; awaiting_retry_job_id?: string }

type McpCode = 'invalid_params' | 'invalid_request' | 'internal'
interface KindRule<K extends ExportFaultKind> {
  /** The envelope code when this fault refuses a call before a job exists. */
  refusal: McpCode
  /** The job record's `error.code` unless the failure point names another
   *  (`finalization_failed`, `output_unavailable`, `cleanup_failed`). */
  job: string
  /** The cause and its subjects, in English. */
  cause: (f: FaultOf<K>) => string
  /** Every option of `options`, said in words. `job` is the failed job, when
   *  the fault is recorded on one. */
  next: (f: FaultOf<K>, job?: string) => string
  options: (f: FaultOf<K>, job?: string) => FaultOption[]
  /** The panel's one sentence for this kind, in the UI language. */
  detail: (t: TFunction, f: FaultOf<K>) => string
}

/** When to retry a busy budget whose refusal named no time. */
const DEFAULT_RETRY_S = 15
const AGAIN: FaultOption = { action: 'new_request_id', tool: 'start_export' }
const list = (xs: readonly (string | number)[]) => xs.length > 6 ? `${xs.slice(0, 6).join(', ')} and ${xs.length - 6} more` : xs.join(', ')
/** An audio effect's name in the UI language; a kind the catalog does not know
 *  is named by itself. */
const effectName = (t: TFunction, kind: string) => { const d = getAudioEffect(kind); return d ? t(d.nameI18nKey) : kind }
const named = (m: FaultMedia) => `'${m.label}' (${m.media_id})`
const STAGE_WORDS: Record<FaultOf<'EncoderFailed'>['stage'], string> = {
  start: 'failed to start', encode: 'failed while encoding', finish: 'failed while finishing', stalled: 'stopped responding and was stopped',
}
const READ_WORDS: Record<FaultOf<'MediaUnreadable'>['stage'], string> = {
  probe: 'decoded', proxy: 'turned into its export proxy', conform: 'read for its audio', decode: 'decoded',
}
const REFUSED_WORDS: Record<FaultOf<'DestinationRefused'>['reason'], string> = {
  permission: 'the app may not write there',
  no_atomic_publish: 'that folder cannot take a finished file without the risk of overwriting one',
  name_too_long: 'the file name is longer than that file system holds',
  not_a_folder: 'its folder is not an existing folder',
}
const DRAW_TOOL: Record<FaultOf<'RendererCannotDraw'>['missing'][number], { tool: string; change?: string[]; words: string }> = {
  effects: { tool: 'delete_effect', words: 'delete_effect on their effects' },
  crop: { tool: 'update_layer_params', change: ['patch'], words: 'update_layer_params with a patch that clears their crop' },
  transitions: { tool: 'delete_transition', words: 'delete_transition on their transitions, which project://transitions lists' },
}

/** Every kind's rule. A kind without one fails to compile. */
const RULES: { [K in ExportFaultKind]: KindRule<K> } = {
  NoMaterial: {
    refusal: 'invalid_params', job: 'export_failed',
    cause: f => `nothing to export: [${f.range.t_start_us}, ${f.range.t_end_us}) µs of the root composition has no ${f.stream === 'video' ? 'visible video clip' : 'audible audio'}`,
    next: f => `read project://tracks to see where material is, then call start_export with a new request_id and a range over material, or with settings.${f.stream === 'video' ? 'include_video false for audio only' : 'include_audio false for video only'}`,
    options: f => [{ action: 'read', resource: 'project://tracks' },
      { action: 'call', tool: 'start_export', change: ['range', f.stream === 'video' ? 'settings.include_video' : 'settings.include_audio'] }, AGAIN],
    detail: (t, f) => t(f.stream === 'video' ? 'export.no_video_material' : 'export.no_audio_material'),
  },
  RendererCannotDraw: {
    refusal: 'invalid_request', job: 'renderer_cannot_draw',
    cause: f => `the export stopped before encoding: this host renders with the ${f.renderer} fallback (no ${f.needs}), which cannot draw ${f.missing.join(' or ')}, and clip(s) ${list(f.layer_ids)} in the range carry them`,
    next: f => `ask the user to export on a computer with GPU acceleration on, or remove them (${f.missing.map(m => DRAW_TOOL[m].words).join('; ')}), then call start_export with a new request_id`,
    options: f => [{ action: 'ask_user', about: `this host has no ${f.needs}` },
      ...f.missing.map((m): FaultOption => ({ action: 'call', tool: DRAW_TOOL[m].tool, ...(DRAW_TOOL[m].change ? { change: DRAW_TOOL[m].change } : {}), layer_ids: f.layer_ids })), AGAIN],
    detail: (t, f) => t('export.renderer_cannot_draw', {
      renderer: f.renderer,
      features: f.missing.map(m => t(`preview.renderer_feature_${m}`)).join(t('preview.renderer_feature_separator')),
    }),
  },
  RendererUnavailable: {
    refusal: 'invalid_request', job: 'renderer_unavailable',
    cause: () => 'the app window that renders exports was not ready, or went away, so nothing was exported',
    next: () => 'ask the user to keep the project open in the app window, then call start_export with a new request_id',
    options: () => [{ action: 'ask_user', about: 'the app window must stay open' }, AGAIN],
    detail: t => t('export.fault.renderer_unavailable'),
  },
  EncoderUnavailable: {
    refusal: 'invalid_params', job: 'encoder_unavailable',
    cause: f => `no ${f.engine ? `${f.engine} ` : ''}encoder on this host can write ${f.codec} at ${f.bit_depth}-bit${f.needs ? ` (the native encoder needs ${f.needs}, which this host lacks)` : ''}${f.attempts?.length ? ` (tried ${list(f.attempts.map(a => a.adapter))})` : ''}`,
    next: f => `call get_export_options to read which codecs and bit depths work, then call start_export with a new request_id and another settings.codec${f.option ? `, or settings.${f.option} set to auto or webcodecs` : ''}`,
    options: f => [{ action: 'call', tool: 'get_export_options' },
      { action: 'call', tool: 'start_export', change: ['settings.codec'] },
      ...(f.option ? [{ action: 'call', tool: 'start_export', change: [`settings.${f.option}`] } satisfies FaultOption] : []), AGAIN],
    detail: (t, f) => f.option ? t('export.encoder_needs_webgl') : t('export_dialog.codec_unsupported', { codec: f.codec.toUpperCase() }),
  },
  EncoderFailed: {
    refusal: 'internal', job: 'export_failed',
    cause: f => {
      const what = f.encoder ? `the ${f.encoder.engine} encoder${f.encoder.name ? ` ${f.encoder.name}` : ''}${f.encoder.hardware ? ' (hardware)' : ''}` : 'the encoder'
      const format = [f.codec, f.bit_depth ? `${f.bit_depth}-bit` : null, f.width && f.height ? `${f.width}×${f.height}` : null].filter(Boolean).join(' ')
      const sent = f.frames_sent === null ? '' : ` after ${f.frames_sent} frames`
      return `${what} ${STAGE_WORDS[f.stage]}${f.stream ? ` on the ${f.stream} stream` : ''}${format ? ` (${format})` : ''}${sent}`
    },
    // Hardware is chosen only under `hw_accel: auto`, so software is the one
    // encoder left to try: this job again, on the CPU (ADR 0192 §4).
    next: (f, job) => f.encoder?.hardware
      ? `call start_export with a new request_id${job ? `, from_job_id ${job}` : ''} and settings.hw_accel software to encode on the CPU`
      : 'call start_export with a new request_id to try once more; if it fails again, ask the user, showing them detail',
    options: (f, job) => f.encoder?.hardware
      ? [{ action: 'call', tool: 'start_export', args: { ...(job ? { from_job_id: job } : {}), settings: { hw_accel: 'software' } } }, AGAIN]
      : [AGAIN, { action: 'ask_user', about: 'the encoder failure in detail' }],
    detail: t => t('export.fault.encoder_failed'),
  },
  MotifUnavailable: {
    refusal: 'invalid_request', job: 'motif_unavailable',
    cause: f => `${f.motifs.map(m => `Motif '${m.motif_id}' is ${m.status} (${m.diagnostic})`).join('; ')}; a clip in the export uses ${f.motifs.length > 1 ? 'them' : 'it'}, so nothing was exported`,
    next: f => `read project://session for why; ${f.motifs.some(m => m.status === 'untrusted') ? 'ask the user to trust the project (File > Trust this project), ' : 'ask the user to '}restore its folder under Motifs/, fix its files, or remove the clips that use it; then call start_export with a new request_id`,
    options: f => [{ action: 'read', resource: 'project://session' },
      { action: 'ask_user', about: f.motifs.some(m => m.status === 'untrusted') ? 'trusting the project' : 'restoring the Motif' }, AGAIN],
    detail: (t, f) => t('export.failed_motif_unavailable', {
      count: f.motifs.length,
      motifs: f.motifs.map(m => t('export.failed_motif_item', { motif: m.motif_id, status: t(`motif_picker.status.${m.status}`) })).join(t('export.list_separator')),
    }),
  },
  MotifFrameFailed: {
    refusal: 'internal', job: 'export_failed',
    cause: f => `Motif '${f.motif_id}' on clip ${f.layer_id} could not render its frame at timeline t_us ${f.t_us} (${f.cause})`,
    next: (f, job) => `call preview_motif on ${f.motif_id} with local_t_s at that frame's time within the clip, or read_motif on ${f.motif_id}, to see why; call start_export with a new request_id${job ? ` and from_job_id ${job}` : ''} to try once more; if it fails again, ask the user, showing them detail`,
    options: (f, job) => [
      { action: 'call', tool: 'preview_motif', args: { motif_id: f.motif_id }, change: ['local_t_s'] },
      { action: 'call', tool: 'read_motif', args: { motif_id: f.motif_id } },
      ...(job ? [{ action: 'call', tool: 'start_export', args: { from_job_id: job } } satisfies FaultOption] : []),
      AGAIN, { action: 'ask_user', about: 'the Motif failure in detail' }],
    detail: t => t('export.fault.motif_frame_failed'),
  },
  MediaUnavailable: {
    refusal: 'invalid_request', job: 'export_failed',
    cause: f => `${f.media.map(m => `media ${named(m)} is ${m.state === 'missing' ? 'missing' : 'changed on disk'}${m.path ? ` at ${m.path}` : ''}`).join('; ')}${f.layer_ids.length ? `; clip(s) ${list(f.layer_ids)} in the range use it` : ''}, so nothing was exported`,
    next: f => `call import_media with the original file (the same bytes relink the item); or import the replacement and call update_layer_params with patch { kind, media_id } on each of clip(s) ${list(f.layer_ids)}; or ask the user where the file went; then call start_export with a new request_id`,
    options: f => [{ action: 'call', tool: 'import_media', change: ['paths'] },
      { action: 'call', tool: 'update_layer_params', change: ['patch'], layer_ids: f.layer_ids },
      { action: 'ask_user', about: 'where the file went' }, AGAIN],
    detail: (t, f) => t('export.fault.media_unavailable', { labels: f.media.map(m => m.label).join(t('export.list_separator')) }),
  },
  MediaUnreadable: {
    refusal: 'invalid_request', job: 'export_failed',
    cause: f => `media ${f.media.map(named).join(', ')} could not be ${READ_WORDS[f.stage]} for the export`,
    next: f => {
      const paths = f.media.map(m => m.path).filter((p): p is string => !!p)
      return `call import_media with the same file${paths.length ? ` (${list(paths)})` : ''} to build it again; if it still fails, import a replacement and call update_layer_params with patch { kind, media_id } on each clip that uses it, or ask the user to replace the file; then call start_export with a new request_id`
    },
    options: f => {
      const paths = f.media.map(m => m.path)
      return [paths.every((p): p is string => !!p) ? { action: 'call', tool: 'import_media', args: { paths } } : { action: 'call', tool: 'import_media', change: ['paths'] },
        { action: 'call', tool: 'update_layer_params', change: ['layer_id', 'patch'] },
        { action: 'ask_user', about: 'replacing the file' }, AGAIN]
    },
    detail: (t, f) => t('export.failed_prepare', { labels: f.media.map(m => m.label).join(t('export.list_separator')) }),
  },
  AudioEffectFailed: {
    refusal: 'invalid_request', job: 'export_failed',
    cause: f => `${f.failures.map(x => x.cause === 'conform' ? `the audio of clip ${x.layer_id} ('${x.label}') could not be read`
      : `${x.effect_id ? `audio effect ${x.effect_id}${x.effect_kind ? ` (${x.effect_kind})` : ''}` : 'the audio effect chain'} on clip ${x.layer_id} ('${x.label}') could not be applied`).join('; ')}; the export never mixes a clip without its effects`,
    next: f => `${f.failures.some(x => x.effect_id) ? 'call update_effect to change the effect or delete_effect to remove it; ' : ''}${f.failures.some(x => !x.effect_id) ? 'ask the user, showing them detail; ' : ''}then call start_export with a new request_id`,
    options: f => [
      ...f.failures.flatMap((x): FaultOption[] => x.effect_id ? [
        { action: 'call', tool: 'update_effect', args: { layer_id: x.layer_id, effect_id: x.effect_id }, change: ['patch'] },
        { action: 'call', tool: 'delete_effect', args: { layer_id: x.layer_id, effect_id: x.effect_id } }] : []),
      ...(f.failures.some(x => !x.effect_id) ? [{ action: 'ask_user', about: 'the audio failure in detail' } satisfies FaultOption] : []), AGAIN],
    detail: (t, f) => f.failures.map(x => x.cause === 'conform' ? t('export.failed_prepare', { labels: x.label })
      : x.effect_kind === null ? t('export.failed_audio_fx_chain', { layer: x.label }) : t('export.failed_audio_fx', { effect: effectName(t, x.effect_kind), layer: x.label })).join(' '),
  },
  DestinationRefused: {
    refusal: 'invalid_params', job: 'export_failed',
    cause: f => `the destination ${f.path} cannot be written: ${REFUSED_WORDS[f.reason]}${f.limit_bytes ? ` (at most ${f.limit_bytes} bytes)` : ''}`,
    next: f => `call start_export with a new request_id and an output_path in another folder (the project's output/ is always one)${f.reason === 'name_too_long' ? ' or with a shorter name' : ''}`,
    options: () => [{ action: 'call', tool: 'start_export', change: ['output_path'] }, AGAIN],
    detail: (t, f) => t('export.fault.destination_refused', { path: f.path }),
  },
  DiskFull: {
    refusal: 'invalid_request', job: 'export_failed',
    cause: f => {
      const disk = f.volume === 'temp' ? 'the disk holding temporary files' : f.volume === 'destination' ? 'the destination disk' : 'a disk the export writes to'
      const free = f.free_bytes === null ? '' : ` (${f.free_bytes} bytes free)`
      return `${disk}${f.path ? ` (${f.path})` : ''} is full${free}`
    },
    next: f => `ask the user to free space on it, then call start_export with a new request_id${f.volume === 'temp' ? '' : ', or with an output_path on another disk'}`,
    options: f => [{ action: 'ask_user', about: 'freeing disk space' },
      ...(f.volume === 'temp' ? [] : [{ action: 'call', tool: 'start_export', change: ['output_path'] } satisfies FaultOption]), AGAIN],
    detail: (t, f) => t('export.fault.disk_full', { path: f.path ?? '' }),
  },
  ResourceBusy: {
    refusal: 'invalid_request', job: 'export_failed',
    cause: f => {
      const need = f.requested_mib == null ? '' : `: this needs about ${f.requested_mib} MiB and ${f.available_mib ?? '?'} MiB of the ${f.budget_mib ?? '?'} MiB budget is free`
      const held = f.holders?.length ? `; held by ${f.holders.slice(0, 4).map(h => `${h.kind.replace(/_/g, ' ')}${h.media_id ? ` of media ${h.media_id}` : ''} (${h.mib} MiB)`).join(', ')}` : ''
      return `not enough processing memory right now${need}${held}`
    },
    next: f => `wait ${f.retry_after_s ?? DEFAULT_RETRY_S} s, then call start_export with a new request_id`,
    options: f => [{ action: 'wait', retry_after_s: f.retry_after_s ?? DEFAULT_RETRY_S }, AGAIN],
    detail: t => t('export.fault.resource_busy'),
  },
  ResourceBudget: {
    refusal: 'invalid_request', job: 'export_failed',
    cause: f => f.host
      ? `this export needs ${f.needed_mib ?? 'more'} MiB of working memory however it is run${f.allowed_mib === undefined ? '' : ` and this computer can spare ${f.allowed_mib} MiB now`}, so it cannot run`
      : `this export needs ${f.needed_mib ?? 'more'} MiB of working memory${f.allowed_mib === undefined ? '' : ` and the allowance is ${f.allowed_mib} MiB`}, so it cannot run at the current settings and waiting will not help`,
    next: f => f.host
      ? 'call start_export with a new request_id and a smaller width and height, or ask the user to close other applications first'
      : `ask the user to raise ${f.setting ?? 'the Memory target'}${f.memory_target_mib ? ` to at least ${f.memory_target_mib} MiB` : ''}, then call start_export with a new request_id`,
    options: f => f.host
      ? [{ action: 'call', tool: 'start_export', change: ['settings.width', 'settings.height'] }, { action: 'ask_user', about: 'closing other applications' }, AGAIN]
      : [{ action: 'ask_user', about: f.setting ?? 'the Memory target' }, AGAIN],
    detail: (t, f) => t(f.host ? 'export.fault.resource_host' : 'export.fault.resource_budget'),
  },
  ExportFailed: {
    refusal: 'internal', job: 'export_failed',
    cause: () => 'the export failed for a reason the app does not classify; detail holds the lower layer\'s own words',
    next: () => 'call start_export with a new request_id to try once more; if it fails again, ask the user, showing them detail',
    options: () => [AGAIN, { action: 'ask_user', about: 'the failure in detail' }],
    detail: t => t('export.fault.export_failed'),
  },
}
const rule = <K extends ExportFaultKind>(f: FaultOf<K>): KindRule<K> => RULES[f.error as K] as KindRule<K>

export const EXPORT_FAULT_KINDS = Object.keys(RULES) as ExportFaultKind[]
export const isExportFault = (value: unknown): value is ExportFault =>
  !!value && typeof value === 'object' && typeof (value as { error?: unknown }).error === 'string' && Object.hasOwn(RULES, (value as { error: string }).error)

/** The envelope code of a refusal that carries `fault`. */
export const faultRefusalCode = (fault: ExportFault): McpCode => rule(fault).refusal
/** A job record's `error.code` for `fault` when its failure point names none. */
export const faultJobCode = (fault: ExportFault): string => rule(fault).job

/** The options an agent has after `fault`. While only finishing failed, they
 *  are the retry and the discard; otherwise the kind's own. */
export function faultOptions(fault: ExportFault, ctx: FaultContext = {}): FaultOption[] {
  const job = ctx.awaiting_retry_job_id
  if (job) return [{ action: 'call', tool: 'retry_export', args: { job_id: job }, change: ['filename'] },
    { action: 'call', tool: 'cancel_export', args: { job_id: job } }, { action: 'ask_user', about: 'the failure in detail' }]
  return rule(fault).options(fault, ctx.job_id)
}

/** The agent's sentence for `fault`: English whatever the UI language, naming
 *  the cause, its ids and every option. */
export function faultMessage(fault: ExportFault, ctx: FaultContext = {}): string {
  const job = ctx.awaiting_retry_job_id
  if (job) return `The export was encoded but finishing the file failed${fault.error === 'ExportFailed' ? '' : `: ${rule(fault).cause(fault)}`}; detail holds the lower layer's own words. Options: call retry_export with job_id ${job} (optionally with a new filename) to finish without encoding again, or cancel_export to discard it; if it fails again, ask the user, showing them detail.`
  return `${faultCause(fault)}. Options: ${rule(fault).next(fault, ctx.job_id)}.`
}

/** The agent's sentence for every fault the start gate found together
 *  (`main/exportJobs.ts` `gate`): one fault's is `faultMessage`'s, several
 *  are each said in full, numbered, so one round fixes them all. */
export function faultsMessage(faults: readonly ExportFault[], ctx: FaultContext = {}): string {
  if (faults.length === 1) return faultMessage(faults[0]!, ctx)
  return `${faults.length} problems stop this export, and nothing was exported; fix all of them before starting it again. ${faults.map((f, i) => `(${i + 1}) ${faultMessage(f, ctx)}`).join(' ')}`
}

/** The envelope code of a refusal carrying `faults`: `invalid_params` only
 *  when an argument fixes every one of them (the error model), else
 *  `invalid_request`, and `internal` if any fault is. */
export function faultsRefusalCode(faults: readonly ExportFault[]): McpCode {
  const codes = new Set(faults.map(faultRefusalCode))
  return codes.has('internal') ? 'internal' : codes.has('invalid_request') ? 'invalid_request' : 'invalid_params'
}

/** The fields a refusal or a job record carries for `faults`: the first
 *  flat with its options, as one fault is carried; with several, `faults`
 *  lists them all (the first included), each with its own options. */
export function faultsData(faults: readonly ExportFault[], ctx: FaultContext = {}): ExportFault & { options: FaultOption[]; faults?: Array<ExportFault & { options: FaultOption[] }> } {
  const [first, ...more] = faults.map(f => ({ ...f, options: faultOptions(f, ctx) }))
  return more.length ? { ...first!, faults: [first!, ...more] } : first!
}

/** Every fault a refusal's data or a job record's `error` carries: its
 *  `faults` when the gate found several, else the one; none when it carries
 *  no fault. The record's own fields are not part of a fault. */
export function faultsOf(value: unknown): ExportFault[] {
  if (!isExportFault(value)) return []
  const bare = ({ code: _code, message: _message, options: _options, faults: _faults, ...fault }: Record<string, unknown>) => fault as ExportFault
  const list = (value as { faults?: unknown }).faults
  return Array.isArray(list) && list.length && list.every(isExportFault) ? list.map(bare) : [bare(value)]
}

/** The cause alone, for a caller whose ways out are not an export's
 *  (`render_frames` shares the readiness gates). */
export function faultCause(fault: ExportFault): string {
  const cause = rule(fault).cause(fault)
  return `${cause.charAt(0).toUpperCase()}${cause.slice(1)}`
}

/** The panel's technical detail: the kind's sentence in the UI language, then
 *  the lower layer's own words. */
export function faultDetail(t: TFunction, fault: ExportFault): string {
  const sentence = rule(fault).detail(t, fault)
  return fault.detail ? `${sentence}\n${fault.detail}` : sentence
}

/** What a failure point knows about the encode in flight, for an
 *  `EncoderFailed` read from a tag. */
export type EncodeContext = Pick<FaultOf<'EncoderFailed'>, 'stream' | 'encoder' | 'codec' | 'bit_depth' | 'width' | 'height'>
const NO_ENCODE: EncodeContext = { stream: null, encoder: null, codec: null, bit_depth: null, width: null, height: null }
/** Leads a native export failure that has a kind; its JSON follows.
 *  LANDMINE: the same literal as `EXPORT_FAULT_TAG` in
 *  `native/src/export/fault.rs`; `fixtures/export-fault-golden.json` pins it
 *  on both sides. */
export const EXPORT_FAULT_TAG = '[export-fault]'
/** The kinds native code classifies. */
const NATIVE_KINDS: ReadonlySet<ExportFaultKind> = new Set<ExportFaultKind>(['EncoderFailed', 'EncoderUnavailable', 'DestinationRefused', 'DiskFull'])
const ENCODE_KEYS = ['stream', 'encoder', 'codec', 'bit_depth', 'width', 'height'] as const

const textOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** The JSON object that opens at `from` in `text`, else null. Words after it
 *  are not part of it. */
function jsonObjectAt(text: string, from: number): unknown {
  let depth = 0
  let quoted = false
  for (let i = from; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '\\') i++
      else if (c === '"') quoted = false
    } else if (c === '"') quoted = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) {
      try { return JSON.parse(text.slice(from, i + 1)) } catch { return null }
    }
  }
  return null
}

/** The native fault `[export-fault] {json}` in `text`, wherever a wrapper or
 *  a step put it; null without one, or with one this side cannot read. */
function taggedFault(text: string): ExportFault | null {
  const at = text.indexOf(EXPORT_FAULT_TAG)
  const open = at < 0 ? -1 : text.indexOf('{', at)
  const value = open < 0 ? null : jsonObjectAt(text, open)
  return isExportFault(value) && NATIVE_KINDS.has(value.error) && typeof value.detail === 'string' ? value : null
}

/** The fault a lower layer's rejection names through a message tag: native
 *  export code's `[export-fault]` (its kind, with its own words as `detail`),
 *  the resource admission's `resource-capacity-exceeded`, the ffmpeg
 *  watchdog's `ffmpeg-stalled`. A Motif frame names its own fault where it
 *  is read (`render/worker/motifStream.ts`). Anything else is
 *  `ExportFailed`. The text stays as `detail`, after `step` (which step it
 *  came from) when one is named. `encode` fills what an `EncoderFailed` left
 *  unknown. */
export function decodeExportFault(error: unknown, encode: Partial<EncodeContext> = {}, step = ''): ExportFault {
  const text = textOf(error)
  const native = taggedFault(text)
  if (native) {
    const own = step ? `${step}: ${native.detail}` : native.detail!
    if (native.error !== 'EncoderFailed') return { ...native, detail: own }
    const known = Object.fromEntries(ENCODE_KEYS.flatMap(k => native[k] == null && encode[k] != null ? [[k, encode[k]]] : []))
    return { ...native, ...known, detail: own }
  }
  const detail = step ? `${step}: ${text}` : text
  if (text.includes(`${RESOURCE_CAPACITY_EXCEEDED}:`)) {
    const reason = resourceFailureReason(text) ?? (/memory is under pressure/.test(text) ? 'pressure' : /exceeds the \d+ MiB allowance/.test(text) ? 'budget-too-small' : 'busy')
    if (reason === 'budget-too-small') return { error: 'ResourceBudget', ...(resourceFailureReason(text) ? { plan_reduced: true } : {}), ...(/"alone":true/.test(text) ? { host: true as const } : {}), detail }
    return { error: 'ResourceBusy', reason, detail }
  }
  if (text.includes(FFMPEG_STALLED)) return { error: 'EncoderFailed', ...NO_ENCODE, ...encode, stage: 'stalled', frames_sent: null, detail }
  return { error: 'ExportFailed', detail }
}

/** A job record's faults: its `error` without the record's own fields, one
 *  per fault the start gate found together (`faultsOf`). */
export function jobFaults(error: { code: string; message: string; [key: string]: unknown } | undefined): [ExportFault, ...ExportFault[]] {
  if (!error) return [{ error: 'ExportFailed' }]
  const [first, ...more] = faultsOf(error)
  return first ? [first, ...more] : [{ error: 'ExportFailed', detail: error.message }]
}
