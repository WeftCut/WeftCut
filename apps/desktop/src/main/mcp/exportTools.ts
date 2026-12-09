import { EXPORT_SETTINGS_SCHEMA } from '../../shared/exportValidation';
import type { McpErrorCode, McpToolErrorJson } from "../state/mcp-commands";
import { describeFault } from "./faultText";
import { faultsData, faultsMessage, faultsOf, faultsRefusalCode, isExportFault } from '../../shared/exportFault';
import { exportWire } from '../../shared/exportJob';
import type { CatalogTool } from './mcpCatalog';
import { EXPORT_PRESET_NAME_LIMIT } from '../../shared/export-presets';

const HELP: Record<string, string> = {
  includeVideo: 'Include video.', includeAudio: 'Include audio; must agree with audio.include if both are set.',
  resolutionHeight: 'Output height in pixels, downscale only. Null follows composition.',
  fps: 'Integer output fps, no upsampling. Null follows composition.', codec: 'Output codec.', quality: 'Target bitrate preset; custom uses custom_bitrate.',
  customBitrate: 'Custom target bitrate in bits/second; null clears the saved target.', rateMode: 'Rate control; quality requires native software encoding.',
  maxBitrate: 'Native VBR peak ceiling in bits/second; null removes the cap.', bufferSize: 'Native VBV buffer in bits; null derives it from rate.',
  proresProfile: 'Profile for ProRes output.', dnxhrProfile: 'Profile for DNxHR output.', crf: 'Native constant quality value; null uses codec default.',
  preset: 'Native software encoder speed preset.', keyframeIntervalSec: 'Seconds between keyframes.', hwAccel: 'Auto prefers native hardware candidates; software forces CPU encoding.',
  encoderEngine: 'Auto: native, or WebCodecs without WebGL.', decodeEngine: 'Source decoding engine for this job.',
  bitDepth: 'Output bit depth. Delivery-codec 10-bit needs explicit experimental opt-in.', container: 'Video container; audio-only uses m4a or mka.',
  audio: 'Audio settings overrides.', include: 'Include audio; must agree with include_audio if both are set.', bitrate: 'Audio bitrate in bits/second.',
  sampleRate: 'Audio sample rate in Hz; null follows composition, or 48000 when the codec cannot encode its rate.', channels: 'Audio channels, mono or stereo; null follows composition.',
};
function exportSettingsSchema(): Record<string, unknown> {
  const visit = (schema: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(schema).map(([k, v]) =>
    [k, k === 'properties' ? Object.fromEntries(Object.entries(v as Record<string, Record<string, unknown>>).map(([name, rule]) =>
      [Object.keys(exportWire({ [name]: null }, true) as object)[0]!, { ...visit(rule), description: HELP[name] }])) : v]));
  return visit(EXPORT_SETTINGS_SCHEMA);
}
/** The longest `get_export_status { wait_s }` blocks, inside every client's
 *  request timeout. */
export const EXPORT_STATUS_MAX_WAIT_S = 60;
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const id = { type: 'string', minLength: 1, description: 'Application-session export job id.' };
const definition = (name: string, description: string, inputSchema: Record<string, unknown>, readOnlyHint: boolean, idempotentHint: boolean, destructiveHint = false): CatalogTool & { description: string; inputSchema: Record<string, unknown> } => ({
  name, description, inputSchema, annotations: readOnlyHint ? { readOnlyHint: true, openWorldHint: false } : { readOnlyHint: false, destructiveHint, idempotentHint, openWorldHint: false },
});
function exportPresetSettingsSchema(): Record<string, unknown> {
  const settings = exportSettingsSchema();
  const properties = { ...settings.properties as Record<string, unknown> };
  for (const key of ['encoder_engine', 'decode_engine', 'hw_accel']) delete properties[key];
  return { ...settings, properties };
}
const presetId = { type: 'string', minLength: 1, description: 'Exact preset ID from list_export_presets. Built-in IDs start with builtin:.' };
const presetName = { type: 'string', minLength: 1, maxLength: EXPORT_PRESET_NAME_LIMIT, description: 'Unique personal preset name, trimmed, at most 40 characters.' };
const presetSettings = { ...exportPresetSettingsSchema(), description: 'Partial portable output settings in snake_case. Omitted fields retain base values.' };
export const EXPORT_PRESET_TOOL_DEFS = [
  definition('list_export_presets', 'List built-in and personal export presets, complete portable settings, default ID and name limit. Available without a project.', schema({}), true, true),
  definition('create_export_preset', 'Create a reusable personal export preset. Copies base_preset_id (default builtin:match) and applies optional settings. Built-in base bitrate is copied as a fixed standard-frame-rate value; use get_export_options with preset_id to inspect project-adapted values. Does not change the default or project settings.', schema({ name: presetName, base_preset_id: presetId, settings: presetSettings }, ['name']), false, false),
  definition('update_export_preset', 'Change a preset in one write: name and/or settings of a personal preset, and/or default: true on any preset, built-ins too. Pass at least one. Existing projects and admitted jobs keep their copied settings.', schema({ preset_id: presetId, name: presetName, settings: presetSettings,
    default: { type: 'boolean', enum: [true], description: 'Use this preset when a project has no saved export settings. Set it on another preset to change it.' } }, ['preset_id']), false, true),
  definition('delete_export_preset', 'Delete a personal export preset. Deleting the default restores builtin:match. Existing projects are unchanged. Built-ins are read-only.', schema({ preset_id: presetId }, ['preset_id']), false, true, true),
];
export const EXPORT_PRESET_TOOLS = new Set(EXPORT_PRESET_TOOL_DEFS.map(d => d.name));
export const EXPORT_TOOL_DEFS = [
  ...EXPORT_PRESET_TOOL_DEFS,
  definition('get_export_options', 'Read effective export settings and composition limits. Optional preset_id previews that preset without changing project settings; otherwise uses saved project settings, then the global default.', schema({ preset_id: presetId }), true, true),
  definition('start_export', 'Start an asynchronous export. Use one request_id per intent; reuse it when reconnecting. Settings, path, extension and an on_conflict: fail collision are refused before a job exists. from_job_id reruns a finished job; fields sent override it. get_export_status { wait_s } reports the actual completed path.', schema({
    request_id: { ...id, maxLength: 200, description: 'Unique export intent id. Reuse with identical arguments after reconnecting.' },
    output_path: { ...id, description: 'Absolute candidate file path in an existing folder or the project output/. Its extension must match the container (.mp4, .mov, .mkv; audio-only .m4a, Opus .mka): get_export_options reports it as extension. Omit for project/output/project-name.ext.' },
    on_conflict: { enum: ['rename', 'fail'], description: 'Default rename adds a number. Fail requires the exact name. Neither overwrites.' },
    preset_id: presetId,
    settings: { ...exportSettingsSchema(), description: 'Partial per-job overrides, applied after preset_id. Without preset_id, uses saved project settings then the global default. Does not change the preset or saved project settings.' },
    range: { ...schema({ t_start_us: { type: 'integer', minimum: 0, description: 'Inclusive start, timeline µs.' }, t_end_us: { type: 'integer', minimum: 1, description: 'Exclusive end, timeline µs.' } }, ['t_start_us', 't_end_us']), description: 'Span inside the root composition, snapped to its frame grid. Omit for the whole composition.' },
    allow_experimental_10bit: { type: 'boolean', description: 'Explicit opt-in for experimental HEVC/AV1 10-bit export.' },
    from_job_id: { ...id, description: 'Finished job whose settings, range, output_path and on_conflict this export starts from. Needs a new request_id.' },
  }), false, false),
  definition('render_frames', 'See the root composition as export renders it (footage, Motifs, text, captions and Groups composited) as JPEGs. Pass t_us, or layer_ids to judge beats over their whole span: each is sampled settled, in the middle, in its exit, and just after every cut or shot change under it. Returns one labelled contact sheet (default) or one image per frame, plus each time and why it was taken. Read-only; refused while an export runs, or (RendererCannotDraw) for frames with effects, crops or transitions the host cannot draw; without: ["effects"] skips effects. Seconds per frame.', schema({
    t_us: { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 1, maxItems: 24, description: 'Timeline times in µs.' },
    layer_ids: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 12, description: 'Root layers to sample over their spans (at most 24 frames in all).' },
    width: { type: 'integer', minimum: 160, maximum: 1920, description: 'Frame width in px; default 640.' },
    sheet: { type: 'boolean', description: 'One contact sheet (default true) or one image per frame.' },
    without: { type: 'array', items: { type: 'string', enum: ['effects'] }, minItems: 1, maxItems: 1, description: 'Skip clip effects; the answer lists them in omitted. Crops and transitions still refuse.' },
  }), true, true),
  definition('get_export_status', 'Read an export job as { job }. Omit job_id for the active job, else the most recent one; job is null only when none has run. wait_s blocks until its state changes. queued waits for resources; job.queued names the holders. Records survive MCP reconnects until the app exits.', schema({ job_id: id, wait_s: { type: 'integer', minimum: 0, maximum: EXPORT_STATUS_MAX_WAIT_S, description: 'Block up to this many seconds for a state change.' } }), true, true),
  definition('retry_export', 'Retry only finalization of an awaiting_retry job. Optional filename changes the basename in the same directory; keep its extension.', schema({ job_id: id, filename: { ...id, description: 'New basename including matching extension. Directory and encoded settings cannot change.' } }, ['job_id']), false, false),
  definition('cancel_export', 'Cancel or discard an export from either entry point. Cancellation drains active work before releasing the project edit lock; wait on get_export_status until terminal.', schema({ job_id: id }, ['job_id']), false, true, true),
];
export const EXPORT_TOOLS = new Set(EXPORT_TOOL_DEFS.map(d => d.name));

/** An export-route refusal (`ExportJobError` / `ExportValidationError`) in the
 *  error model: the job service's own code becomes the variant, the envelope
 *  code is the documented one, and the text says what to do next. The job
 *  record's `error.code` (a failed job's cause) keeps the service's codes;
 *  this table is only for a call that is refused. */
const EXPORT_REFUSALS: Record<string, { code: McpErrorCode; error: string; next?: string }> = {
  invalid_params: { code: 'invalid_params', error: 'InvalidArgument' },
  preset_not_found: { code: 'invalid_params', error: 'ExportPresetNotFound' },
  job_not_found: { code: 'invalid_params', error: 'ExportJobNotFound', next: 'get_export_status without job_id reports the current job' },
  output_conflict: { code: 'invalid_params', error: 'PathExists', next: "send another output_path, or on_conflict 'rename' to add a number" },
  output_parent_missing: { code: 'invalid_params', error: 'PathNotFound', next: 'create the folder first or choose another output_path' },
  // The native refusal names the folder and says to choose another.
  output_unavailable: { code: 'invalid_params', error: 'OutputUnavailable' },
  request_id_conflict: { code: 'invalid_params', error: 'RequestIdConflict', next: 'reuse a request_id only with the same arguments; send a new one for a new export' },
  export_busy: { code: 'invalid_request', error: 'ExportBusy', next: 'get_export_status reports its progress; wait for it to finish, or cancel_export it' },
  export_active: { code: 'invalid_request', error: 'ExportBusy', next: 'get_export_status reports its progress; retry when it is terminal' },
  renderer_unavailable: { code: 'invalid_request', error: 'RendererUnavailable' },
  no_project_open: { code: 'invalid_request', error: 'NoProjectOpen' },
  project_busy: { code: 'invalid_request', error: 'ProjectBusy' },
  app_closing: { code: 'invalid_request', error: 'AppClosing' },
  not_retryable: { code: 'invalid_request', error: 'ExportNotRetryable', next: 'get_export_status reports its state; only awaiting_retry can be retried' },
  render_timeout: { code: 'internal', error: 'RenderTimeout', next: 'retry with fewer t_us or a smaller width' },
  render_failed: { code: 'internal', error: 'RenderFailed' },
  renderer_cannot_draw: { code: 'invalid_request', error: 'RendererCannotDraw' },
  export_unavailable: { code: 'internal', error: 'ExportUnavailable' },
}
export function exportRefusal(e: { code: string; message: string; data?: unknown }): McpToolErrorJson {
  const known = EXPORT_REFUSALS[e.code]
  // An export fault refuses with its kind's code, words and options, and
  // the faults a start gate found together with all of theirs
  // (`exportFaultError`); `render_frames` words its `RendererCannotDraw` for
  // itself and keeps them.
  if (isExportFault(e.data) && e.code !== 'renderer_cannot_draw') {
    const faults = faultsOf(e.data)
    return { code: faultsRefusalCode(faults), message: faultsMessage(faults), data: faultsData(faults) }
  }
  // Any other typed refusal names its own variant in its data and is passed on whole.
  const typed = e.data !== null && typeof e.data === 'object' && typeof (e.data as { error?: unknown }).error === 'string'
  if (typed && known) return { code: known.code, message: e.message, data: e.data }
  // A render that failed for a reason with its own family (the admission
  // budget was busy, a file could not be written) is refused as that family.
  const fault = describeFault(e.message)
  if (fault.error && (known?.code ?? 'internal') === 'internal') return { code: fault.code ?? 'internal', message: fault.message, data: { error: fault.error, ...fault.data } }
  const error = known?.error ?? e.code.split('_').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join('')
  return { code: known?.code ?? 'internal', message: known?.next ? `${e.message} — ${known.next}` : e.message, data: { error } }
}

/** The refusal for argument names a tool does not take, naming each one and,
 *  where another export tool takes it, that tool (`get_export_options
 *  { range }` → `start_export`). */
export function unknownExportArguments(tool: string, keys: string[]): McpToolErrorJson {
  const takes = (key: string) => EXPORT_TOOL_DEFS.filter(d => d.name !== tool && key in (d.inputSchema.properties as Record<string, unknown>)).map(d => d.name)
  const nearest = keys.map(key => ({ key, tools: takes(key) }))
  const hints = nearest.filter(n => n.tools.length).map(n => `${n.tools.join(' or ')} takes ${n.key}`)
  const allowed = Object.keys(EXPORT_TOOL_DEFS.find(d => d.name === tool)!.inputSchema.properties as Record<string, unknown>)
  return {
    code: 'invalid_params',
    message: `${tool} does not take ${keys.join(', ')}${hints.length ? ` (${hints.join('; ')})` : ''}; it takes ${allowed.length ? allowed.join(', ') : 'no arguments'}`,
    data: { error: 'UnknownArgument', field: keys[0], fields: keys, options: nearest.flatMap(n => n.tools.map(t => ({ action: 'call', tool: t, field: n.key }))) },
  }
}
