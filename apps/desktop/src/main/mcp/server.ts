import { EXPORT_TOOL_DEFS, EXPORT_TOOLS, EXPORT_PRESET_TOOLS, EXPORT_STATUS_MAX_WAIT_S, exportRefusal, unknownExportArguments } from "./exportTools";
import { beatSamples } from "./frameSamples";
import { bestSegmentText, compositionShots, SHEET_MAX_CELLS, sheetCells, shotDurations, type CompositionShot, type SourceShotSpan } from "./compositionShots";
import { runExportPresetTool } from './exportPresetTools';
import { ExportJobError } from "../exportJobs";
import { ExportValidationError } from "../../shared/exportValidation";
import { exportWire } from "../../shared/exportJob";
import { beginModelUse } from "../model-usage";
import { randomUUID } from 'node:crypto'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  type CallToolRequest,
  type ReadResourceRequest,
  type GetPromptRequest,
  type ServerResult,
  ErrorCode,
  McpError,
} from '@modelcontextprotocol/sdk/types.js'
import type { CaptureArgs } from '../motif/captureQueue.js'
import { MotifError } from '../../shared/motifs/errors.js'
import type { MotifFramePriority } from '../../shared/motifs/frameTransport.js'
import { APP_SCOPE_RESOURCES, HYBRID_TOOLS, routeMcpTool, servesWithoutProject } from './mutationTools.js'
import { canonicalizeProps, MotifPropError, type Manifest } from '../../shared/motifs/catalog.js'
import { mediaPropProblem } from '../../shared/motifs/mediaProp.js'
import { agentMotifRow, shapeMotifMcpResult } from './motifResult.js'
import { composeMotifSheet } from './motifSheet.js'
import { untrustedRefusal } from '../motif/motifTools.js'
import { runHybrid } from '../state/hybrids.js'
import { CLIP_SLICE_TOOLS, HEARD_SLICE_TOOLS, resolveClipSliceArgs, resolveClipsArgs, resolveHeardSliceArgs, resolvePauseComputeArgs, TWO_SLICE_TOOLS, resolveTwoSliceArgs } from '../state/clip-slice-forward.js'
import { resolvePauseSubject } from '../state/pauseSubject.js'
import { sourceSignature } from '../state/mutations/textCorrection.js'
import { serveProjectResource, buildResourceInjection, RESOURCE_NOT_FOUND } from '../state/resource-views.js'
import { withDerivativeState } from '../state/derivative-jobs.js'
import type { TsActorHost } from '../state/ts-actor-host.js'
import type { MediaItem } from '../state/model.js'
import type { VoiceoverArgs } from '../speech-config.js'
import type { ActorHandle, ChangeEvent } from '../state/actor.js'
import { mergeMcpCatalog, mergeMcpResources } from './mcpCatalog.js'
import { MCP_TOOL_DEFS, MCP_TOOLS, McpArgError, mcpDef, type McpErrorCode, type McpToolErrorJson, type ToolAnnotations } from '../state/mcp-commands.js'
import { NO_PROJECT_OPEN_MESSAGE, noProjectOpenResult, toolErrorResult, thrownToToolError, UnknownToolError } from './toolResult.js'
import { toolRecord } from '../state/mcp-results.js'
import { mcpActor, normalizeClientName } from '../state/mcp-actor.js'
import { libraryHost } from '../../shared/motifs/projectMotifs.js'
import { argProblemMessage } from './argCheck.js'
import { importRecord, shapeHybridResult } from './hybridResult.js'
import { PROJECT_TOOLS, runProjectTool } from './projectTools.js'
import { OPEN_COMPANION, runOpenCompanion } from './companionTool.js'
import { EditorNotReadyError } from './playheadView.js'
import { SHOW_WALKTHROUGH, editorUiRefusal, readEditorUi, runShowWalkthrough } from './editorUi.js'
import { MOTIF_TOOL_DEFS, MOTIF_RESOURCE_DEFS } from './motifToolDefs.js'
import { HOST_RESOURCE_DEFS, HOST_RESOURCE_TEMPLATES, mediaResourceDefs } from './hostResources.js'
import { isSkillUri, readSkillResource, readSkillView, skillResourceDefs } from './skillResources.js'
import { mcpInstructions } from './instructions.js'
import { hostSessionOf } from './inbox.js'
import { AgentServiceError } from '../agent/activity.js'
import { effectsCatalogView } from '../../shared/effects/catalogView.js'
import { withLog, NO_MCP_LOG, type McpCommitWindow, type McpLogDeps, type McpRowSummary } from './withLog.js'
import { TACK_TOOLS, isTacksUri, readTacksResource, readTacksView, runTackTool } from './tackTools.js'
import { heldForAudit } from '../lint/audits.js'
import { ComputeCancelledError, type ComputeCaller } from '../compute/jobs.js'
import { clipJobSpec } from '../compute/clipJob.js'
import { mcpComputeCaller } from './computeCaller.js'
import { COMPUTE_TOOLS, type ComputeTool } from '../../shared/compute-jobs.js'

type Backend = import('@weftcut/core').Backend

interface Envelope {
  ok: boolean
  result?: unknown
  error?: { code: McpErrorCode; message: string; data?: unknown }
}
/** Envelope code → JSON-RPC code. `not_found` is Rust's resource-not-found,
 *  which MCP spells `-32002`; for a TOOL it means an unknown name, and
 *  `unwrapToolEnvelope` turns that into `UnknownToolError` before this map. */
const CODE_MAP: Record<string, number> = {
  invalid_params: -32602, invalid_request: -32600, not_found: RESOURCE_NOT_FOUND, internal: -32603,
}

/** Map a parsed {ok,result|error} envelope to the SDK result, or THROW the
 *  SDK-shaped error. The throwing form is right for `resources/read` and
 *  `prompts/get`, whose results have no `isError` slot, and for the renderer's
 *  own clip-compute path (`callClipComputeTool`), where a throw is what the IPC
 *  bridge turns into a rejected promise. A TOOL call never surfaces one of these
 *  to an agent: `handleCallTool` catches it and answers with an `isError`
 *  result (`toolResult.ts`). The TS actor.mcpCall returns this same envelope
 *  shape as Rust's reply(). */
function unwrapEnvelope(env: Envelope): unknown {
  if (env.ok) return env.result
  const err = env.error!
  const { message, data } = withDerivativeState(err)
  const e = new Error(message) as Error & { code?: number; data?: unknown }
  e.code = CODE_MAP[err.code] ?? -32603
  e.data = data
  throw e
}
function unwrap(json: string): unknown { return unwrapEnvelope(JSON.parse(json) as Envelope) }

/** Per-call speech config provider (transcribe_clip): the merged backend-config
 *  snapshot the stateless resolver reads (ADR 0036) keyed by backend tag, plus
 *  the selected engine, injected as a SOFT preference. Built at call time, so a
 *  key saved or a model switched a moment ago is what the next call runs on. */
export type SpeechProvider = () => {
  config: Record<string, unknown>
  preferred: string | null
  /** The languages the selected model covers, by backend tag (its catalog
   *  entry's); absent → the engine is taken to cover any. */
  languages?: Record<string, readonly string[]>
}
const NO_SPEECH: SpeechProvider = () => ({ config: {}, preferred: null })

/** Per-call voiceover arguments (`toVoiceoverArgs`). `list_voices` gets them
 *  here; `synthesize_speech` at the host's compute facade, from the same
 *  provider. */
export type VoiceoverProvider = () => VoiceoverArgs
const NO_VOICEOVER: VoiceoverProvider = () => ({ speech_config: {}, voiceover_backend: null, voiceover_model: null })

/** Per-call VLM config provider (describe_clip + media://{id}/description): the
 *  merged backend-config snapshot the stateless resolver reads (ADR 0024) keyed
 *  by backend tag, plus the user's SOFT preferred engine. Like speech's, it is
 *  not held on the napi `Backend` — it rides in with each call.
 *
 *  `preferred`, `language`, `fps` and `focus` ride along because the description
 *  cache is keyed by all four — `preferred` through the backend it resolves and
 *  that backend's model label: the tool that WRITES a cache entry and the
 *  resource that READS one have to name the same view or every source reads as
 *  undescribed. One provider, so they cannot disagree — and it is the app's
 *  Video-understanding settings, not this layer's guess.
 *  `null` = the caller has no UI to speak for (a bare-core read), which Rust
 *  resolves to no preference / `Language::DEFAULT_TAG` / `DEFAULT_FPS` /
 *  `Focus::General`. */
export type VlmProvider = () => {
  config: Record<string, unknown>
  preferred: string | null
  language: string | null
  fps: number | null
  focus: string | null
}
const NO_VLM: VlmProvider = () => ({
  config: {},
  preferred: null,
  language: null,
  fps: null,
  focus: null,
})

/** The baked peaks file `detect_pauses` must read for one SUBJECT Audio layer,
 *  or `null` for "the media's own" (spec Decision 11). Supplied by the host,
 *  because the bake state lives in main's audio-fx baker and nowhere else — it
 *  is a derivation, never project state (ADR 0063).
 *
 *  A build with no baker (every test harness, a bare-core call) answers `null`
 *  and reads the raw peaks, which is the same fallback a not-yet-baked layer
 *  takes. */
export type PeaksPathProvider = (subjectLayerId: string) => string | null
const NO_PEAKS_PATH: PeaksPathProvider = () => null

/** One Motif frame as a base64 PNG (`MotifCapturer.capturePng`). The host
 *  supplies it once the capturer exists; until then, and in a build without
 *  one, a preview is refused as `closed`. */
export type MotifPngCapture = (args: CaptureArgs, options: { priority: MotifFramePriority }) => Promise<string>
const NO_MOTIF_CAPTURE: MotifPngCapture = () => Promise.reject(new MotifError('closed', 'Motif capture is not available yet'))

/** The arguments `preview_motif` takes: its advertised schema's, no alias. */
const PREVIEW_MOTIF_ARGS: ReadonlySet<string> = new Set(Object.keys((MOTIF_TOOL_DEFS.find((d) => d.name === 'preview_motif')!.inputSchema as { properties: Record<string, unknown> }).properties))
/** A `preview_motif` frame's width when no bound is given, and the most
 *  frames one sheet holds: `render_frames`' own. */
const PREVIEW_FRAME_WIDTH = 640
const PREVIEW_MAX_FRAMES = 24

/** One clip-compute tool call: resolve the `{ layer, media }` slice from the
 *  actor (the sole state owner), inject the engine-selection hints the stateless
 *  Rust resolvers read, dispatch, and unwrap the envelope.
 *
 *  Exported because the renderer reaches the same tools through
 *  `backend:invoke`'s `clipCompute` route (`state/router.ts`), and both surfaces
 *  must be ONE code path: a human and an agent asking the same clip the same
 *  question have to get the same engine and the same slice, and two copies of
 *  this injection would be exactly how that stops being true.
 *
 *  Read/compute only — no arm here writes. The write half of a recipe (the SRT
 *  a transcript becomes, the layer a synthesis lands as) is a hybrid channel.
 *
 *  `transcribe_clip` / `describe_clip` run as JOBS when the host has the
 *  registry (`tsHost.computeJobs`, ADR 0121): the same question about the same
 *  source span joins the job already running, whoever asked, and `caller` says
 *  how this one may cancel, leave, and hear the phases. A cancelled job throws
 *  `ComputeCancelledError`. A host without the registry (a test stub, a bare
 *  harness) calls the backend directly, as before. */
export async function callClipComputeTool(
  backend: Backend,
  tsHost: TsActorHost,
  name: string,
  args: Record<string, unknown>,
  getSpeech: SpeechProvider = NO_SPEECH,
  getVlm: VlmProvider = NO_VLM,
  peaksPathFor: PeaksPathProvider = NO_PEAKS_PATH,
  caller?: ComputeCaller,
): Promise<ServerResult> {
  // `detect_pauses` takes its own resolver: the slice is the SUBJECT Audio
  // layer, not the layer the caller named, and the peaks file rides with it
  // (spec Decisions 1 and 11).
  const merged = name === 'detect_pauses'
    ? resolvePauseComputeArgs(args, tsHost.actor.snapshot(), peaksPathFor)
    : HEARD_SLICE_TOOLS.has(name) ? resolveHeardSliceArgs(name, args, tsHost.actor.snapshot())
    : resolveClipSliceArgs(args, tsHost.actor.snapshot())
  // ADR 0064: inject the explicitly selected model backend. None stays unset;
  // native resolution does not choose another configured model implicitly.
  // An agent's explicit backend override remains authoritative.
  // Speech, like vision below, resolves against the per-call configuration
  // (ADR 0036): nothing is held natively, so this injection is the whole config.
  if (name === 'transcribe_clip') {
    const speech = getSpeech()
    merged.speech_config = speech.config
    if (speech.languages) merged.model_languages = speech.languages
    if (merged.backend == null && speech.preferred && speech.preferred !== 'auto') {
      merged.preferred_backend = speech.preferred
    }
  }
  // Vision resolves against the selected profile's per-call configuration.
  if (name === 'describe_clip') {
    const vlm = getVlm()
    merged.vlm_config = vlm.config
    if (merged.backend == null && vlm.preferred && vlm.preferred !== 'auto') {
      merged.preferred_backend = vlm.preferred
    }
    // The UI language as the DEFAULT and not an override: `language` is an
    // advertised arg, so an agent asking for Japanese prose about a clip must
    // get it whatever the app's chrome is set to. Only an unset one is filled —
    // and filling it here rather than leaving it to Rust's own default is what
    // makes the renderer's runs land in the view the shot rows read back.
    if (merged.language == null && vlm.language) merged.language = vlm.language
    // The other two view axes take the same default-not-override rule, for the
    // same reason: an agent that asked for a specific sampling or focus keeps
    // it, and an omitted one is filled from the app's setting — which is what
    // makes a renderer run land in the view the shot rows read back.
    if (merged.fps == null && vlm.fps != null) merged.fps = vlm.fps
    if (merged.focus == null && vlm.focus) merged.focus = vlm.focus
  }
  if (merged.media) {
    const unheld = await refuseUnheldSources(tsHost, name, [merged.media])
    if (unheld) return unheld
  }
  // The registry holds the model lease for the job's whole native life, not
  // per caller; an unresolved slice runs plain — Rust refuses it at once.
  const spec = COMPUTE_TOOLS.has(name) && tsHost.computeJobs ? clipJobSpec(name as ComputeTool, merged) : null
  if (spec) return unwrap(await tsHost.computeJobs!.run(spec, caller)) as ServerResult
  const release = COMPUTE_TOOLS.has(name) ? beginModelUse() : () => {}
  try { return unwrap(await backend.mcpCallTool(name, JSON.stringify(merged))) as ServerResult }
  finally { release() }
}

/** `transcribe_clip { layer_ids }`: one clip-compute run per layer, in order,
 *  each answered with the `source` `apply_transcripts` checks — the layer that
 *  was read (a VideoClip's linked Audio member) and its signature at the start
 *  of the run. A layer that refuses goes to `failed` with its message, so one
 *  bad id does not throw away the runs before it; the call is an error only
 *  when every layer refused. */
async function transcribeLayers(
  backend: Backend, tsHost: TsActorHost, args: Record<string, unknown>,
  getSpeech: SpeechProvider, getVlm: VlmProvider, peaksPathFor: PeaksPathProvider, compute?: ComputeCaller,
): Promise<ServerResult> {
  const { layer_ids: ids, ...rest } = args as { layer_ids: string[] } & Record<string, unknown>
  if (!Array.isArray(ids) || ids.length === 0) return toolErrorResult({ code: 'invalid_params', message: 'transcribe_clip: layer_ids names no layer', data: { field: 'layer_ids' } })
  if (new Set(ids).size !== ids.length) return toolErrorResult({ code: 'invalid_params', message: 'transcribe_clip: layer_ids names a layer twice', data: { field: 'layer_ids' } })
  if (ids.length > 1 && (rest.t_start_us != null || rest.t_end_us != null))
    return toolErrorResult({ code: 'invalid_params', message: 'transcribe_clip: t_start_us / t_end_us narrow one layer\'s window — send them with a single layer id', data: { field: 't_start_us' } })
  const transcripts: Array<Record<string, unknown>> = []
  const failed: Array<{ layer_id: string; message: string }> = []
  let firstFailure: ServerResult | null = null
  for (const id of ids) {
    const snapshot = tsHost.actor.snapshot()
    const subject = resolvePauseSubject(id, snapshot)
    const source = subject.ok ? { layer_id: subject.subject.id, signature: sourceSignature(subject.subject) } : null
    let result: ServerResult
    try { result = await callClipComputeTool(backend, tsHost, 'transcribe_clip', { ...rest, layer_id: id }, getSpeech, getVlm, peaksPathFor, compute) }
    catch (e) {
      if (!(e instanceof McpArgError)) throw e
      result = toolErrorResult(e.toJson())
    }
    const r = result as { isError?: boolean; content?: Array<{ text?: string }> }
    const text = r.content?.[0]?.text ?? ''
    if (r.isError || !source) {
      failed.push({ layer_id: id, message: text || 'the layer plays no sound' })
      firstFailure ??= result
      continue
    }
    transcripts.push({ source, ...(JSON.parse(text) as Record<string, unknown>) })
  }
  if (transcripts.length === 0 && ids.length === 1 && firstFailure) return firstFailure
  if (transcripts.length === 0) return toolErrorResult({ code: 'invalid_request', message: `transcribe_clip: every layer refused — ${failed.map((f) => `${f.layer_id}: ${f.message}`).join('; ')}`, data: { failed } })
  return toolRecord({ transcripts, ...(failed.length ? { failed } : {}) }) as unknown as ServerResult
}

/** What an agent reads for a cancelled job. Only a job someone ELSE cancelled
 *  ever reaches a client — one that cancelled its own call gets no response at
 *  all, by the protocol — so the text names who did it when it was the user. */
function cancelledToolResult(e: ComputeCancelledError): ServerResult {
  return toolErrorResult({ code: 'cancelled', message: e.message, data: { job_id: e.jobId, cancelled_by: e.reason } })
}

/** The Rust catalog is static for the life of the process — `tool_table!` is a
 *  compile-time table — so it is parsed once per backend and shared by
 *  `tools/list`, `resources/list` and the argument gate below. Keyed weakly on
 *  the backend object so a test's fake backend is its own catalog. */
interface RustCatalog {
  tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown>; input_schema?: Record<string, unknown>; annotations?: ToolAnnotations }>
  resources: Array<{ uri: string; name?: string; description?: string; mimeType?: string }>
}
const rustCatalogs = new WeakMap<object, Promise<RustCatalog>>()
export function rustCatalog(backend: Backend): Promise<RustCatalog> {
  let p = rustCatalogs.get(backend)
  if (!p) {
    p = backend.mcpCatalog().then((json) => {
      const c = JSON.parse(json) as Partial<RustCatalog>
      return { tools: c.tools ?? [], resources: c.resources ?? [] }
    })
    // A failed read must not poison every later call with the same rejection.
    p.catch(() => { rustCatalogs.delete(backend) })
    rustCatalogs.set(backend, p)
  }
  return p
}

/** A tool's parsed envelope → the SDK result. A refusal becomes an `isError`
 *  result (`toolResult.ts`); only an unknown tool name still throws, because
 *  that is a malformed request and not a tool's answer. */
function unwrapToolEnvelope(json: string, name: string): ServerResult {
  const env = JSON.parse(json) as Envelope
  if (env.ok) return env.result as ServerResult
  const err = env.error!
  if (err.code === 'not_found') throw new UnknownToolError(name)
  return toolErrorResult({ ...err, ...withDerivativeState(err) })
}

/** The argument gate for the routes that have no TS parser of their own.
 *
 *  A TS-owned hybrid def (`auto_split_by_shot`, `remove_pauses`) carries a
 *  `parseDedicated`; running it here refuses a malformed id in the same words
 *  every table tool uses (the bijection gate runs it too, but on fixtures). A
 *  motif tool and a Rust-sourced tool are checked against their advertised
 *  schema (`argCheck.ts`), so a missing `draft_id` or a `mode` outside its enum
 *  is named here rather than surfacing as a store lookup for `undefined`, and
 *  a Rust tool missing two fields is refused once in its own vocabulary instead
 *  of serde's one-field-at-a-time text. Returns the refusal, or null when the
 *  args pass. */
async function refuseBadArgs(backend: Backend, name: string, args: Record<string, unknown>): Promise<ServerResult | null> {
  if (HYBRID_TOOLS.has(name) && MCP_TOOLS.has(name)) {
    try { mcpDef(name).parseDedicated?.(args) }
    catch (e) { if (e instanceof McpArgError) return toolErrorResult(e.toJson()); throw e }
    return null
  }
  const motif = MOTIF_TOOL_DEFS.find((d) => d.name === name)
  const tool = motif ? undefined : (await rustCatalog(backend)).tools.find((t) => t.name === name)
  const schema = motif?.inputSchema ?? tool?.inputSchema ?? tool?.input_schema
  const message = schema ? argProblemMessage(name, schema, args) : null
  return message === null ? null : toolErrorResult({ code: 'invalid_params', message })
}

/** The names whose advertised `annotations.readOnlyHint` is true, from the
 *  same merged catalog `tools/list` serves, once per backend. A Rust catalog
 *  that cannot be read leaves the TS-owned reads, so the split degrades to
 *  "Rust tools are operations" rather than to a throw on every call. */
const readOnlySets = new WeakMap<Backend, Promise<Set<string>>>()
function readOnlyTools(backend: Backend): Promise<Set<string>> {
  let p = readOnlySets.get(backend)
  if (!p) {
    const names = (rust: ReadonlyArray<{ name: string; annotations?: ToolAnnotations }>): Set<string> =>
      new Set(mergeMcpCatalog(rust, [...MCP_TOOL_DEFS, ...MOTIF_TOOL_DEFS, ...EXPORT_TOOL_DEFS]).filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name))
    // A backend that throws synchronously (no catalog method at all, as some
    // test doubles have) is the same case as one whose catalog rejects.
    const attempt = Promise.resolve().then(() => rustCatalog(backend)).then((c) => names(c.tools))
    // Only a catalog that was read is remembered: a failed read answers the
    // TS-owned reads for this call and is retried on the next.
    attempt.catch(() => { if (readOnlySets.get(backend) === p) readOnlySets.delete(backend) })
    p = attempt.catch(() => names([]))
    readOnlySets.set(backend, p)
  }
  return p
}

/** A tool that reads a pool item's bytes is refused when its file no longer
 *  holds them: the answer would be cached under the bytes the item records
 *  (ADR 0153). Null when every source is there and holds them. An item still
 *  importing, or none at all, is left to the tool. */
export async function refuseUnheldSources(tsHost: Pick<TsActorHost, 'poolFiles'>, name: string, sources: unknown[]): Promise<ServerResult | null> {
  for (const media of sources as (MediaItem | null | undefined)[]) {
    if (!media) continue
    const unheld = await unheldSource(tsHost, name, media)
    if (unheld) return toolErrorResult({ code: 'invalid_request', message: unheld.message, data: { error: unheld.error, media_id: media.id } })
  }
  return null
}

/** Why a source file can no longer be read as its media, or `null` when it can. */
async function unheldSource(tsHost: Pick<TsActorHost, 'poolFiles'>, name: string, media: MediaItem): Promise<{ error: 'SourceMissing' | 'SourceChanged'; message: string } | null> {
  const state = await tsHost.poolFiles.settle(media)
  if (state === 'missing') return { error: 'SourceMissing', message: `${name}: the source file ${media.path_abs} is missing — import the original file again to restore it` }
  if (state === 'changed') return { error: 'SourceChanged', message: `${name}: ${media.path_abs} was changed outside WeftCut and no longer holds this media — import the original file again to restore it, or import the new file as new media` }
  return null
}

/** `analyze_clips`: every item gets its slice, and an item whose source file
 *  is missing or changed carries that refusal for Rust to answer in its place,
 *  so one unreadable source does not refuse the rest. */
async function analyzeClips(backend: Backend, tsHost: TsActorHost, args: Record<string, unknown>): Promise<ServerResult> {
  const merged = resolveClipsArgs(args, tsHost.actor.snapshot())
  for (const clip of merged.clips) {
    const media = clip.media as MediaItem | null
    const unheld = media ? await unheldSource(tsHost, 'analyze_clips', media) : null
    if (unheld) clip.unheld = unheld.message
  }
  return unwrapToolEnvelope(await backend.mcpCallTool('analyze_clips', JSON.stringify(merged)), 'analyze_clips')
}

/** CallTool routing (tsHost present): mutations → TS actor.mcpCall, hybrid →
 *  runHybrid, rust → backend (native reads/compute that take an injected state slice).
 *
 *  Every failure inside a tool comes back as an `isError` RESULT, whatever route
 *  raised it and however it was raised — an envelope, a thrown `CommandError`
 *  JSON, serde text, an OS message. The one throw that escapes is an unknown
 *  tool name, which the SDK turns into the JSON-RPC error the spec reserves for
 *  it. `withLog` and the activity service both read `isError`, so a refusal is
 *  still logged as a failed call. */
export async function handleCallTool(
  backend: Backend,
  getTsHost: () => TsActorHost | null,
  name: string,
  args: Record<string, unknown>,
  getSpeech: SpeechProvider = NO_SPEECH,
  getVlm: VlmProvider = NO_VLM,
  peaksPathFor: PeaksPathProvider = NO_PEAKS_PATH,
  client?: string,
  compute?: ComputeCaller,
  captureMotifPng: MotifPngCapture = NO_MOTIF_CAPTURE,
  companionLink: string | null = null,
  getVoiceover: VoiceoverProvider = NO_VOICEOVER,
): Promise<ServerResult> {
  const route = routeMcpTool(name)
  // Nothing the user can see is open: every project tool refuses before it
  // reaches a project (the startup placeholder, or the one the user closed).
  // Synchronous, so the ts route's commit prefix below is untouched; only the
  // refusal path awaits, to keep an unknown name the JSON-RPC error it is.
  if (noProjectOpen(getTsHost()) && !servesWithoutProject(name, args)) {
    if (!(await isKnownTool(backend, name))) throw new UnknownToolError(name)
    return noProjectOpenResult()
  }
  try {
    // LANDMINE: no `await` may precede this call — the 'ts' route commits inside
    // `dispatchTool`'s synchronous prefix, and `withLog`'s commit window closes
    // at the first await (see its window-integrity cases).
    return await dispatchTool(backend, getTsHost, route, name, args, getSpeech, getVlm, peaksPathFor, client, compute, captureMotifPng, companionLink, getVoiceover)
  } catch (e) {
    if (e instanceof ComputeCancelledError) return cancelledToolResult(e)
    if (e instanceof ExportValidationError || e instanceof ExportJobError) return toolErrorResult(exportRefusal(e))
    if (e instanceof UnknownToolError) throw e
    // The motif store's failures are the caller's — an unknown Motif, an id
    // already installed — so a plain message there is `invalid_params`. A
    // compute or hybrid failure is not, unless it reads like an argument fault,
    // which `thrownToToolError` tells apart.
    return toolErrorResult(thrownToToolError(e, route === 'motif' ? 'invalid_params' : 'internal', name))
  }
}

/** True when a host is attached and the user has no project open. A host
 *  without the record (a test stub) is not gated. */
function noProjectOpen(tsHost: TsActorHost | null): boolean {
  return typeof tsHost?.openedProject === 'function' && tsHost.openedProject() === null
}

async function isKnownTool(backend: Backend, name: string): Promise<boolean> {
  if (EXPORT_TOOLS.has(name) || MCP_TOOLS.has(name) || HYBRID_TOOLS.has(name) || routeMcpTool(name) === 'motif') return true
  return (await rustCatalog(backend)).tools.some((t) => t.name === name)
}

async function dispatchTool(
  backend: Backend,
  getTsHost: () => TsActorHost | null,
  route: ReturnType<typeof routeMcpTool>,
  name: string,
  args: Record<string, unknown>,
  getSpeech: SpeechProvider,
  getVlm: VlmProvider,
  peaksPathFor: PeaksPathProvider,
  client: string | undefined,
  compute: ComputeCaller | undefined,
  captureMotifPng: MotifPngCapture,
  companionLink: string | null,
  getVoiceover: VoiceoverProvider,
): Promise<ServerResult> {
  const tsHost = getTsHost()
  if (route === 'export') {
    const definition = EXPORT_TOOL_DEFS.find(d => d.name === name);
    if (!definition) throw new UnknownToolError(name);
    const properties = definition.inputSchema.properties as Record<string,unknown>;
    const unknown = Object.keys(args).filter(key => !(key in properties));
    if (unknown.length) return toolErrorResult(unknownExportArguments(name, unknown));
    if (EXPORT_PRESET_TOOLS.has(name)) {
      if (!tsHost) throw new ExportJobError('export_unavailable', 'Export preset preferences are unavailable');
      const record = await runExportPresetTool(tsHost, name, args);
      return { content: [{ type: 'text', text: JSON.stringify(record) }], structuredContent: record } as ServerResult;
    }
    const jobs = tsHost?.exportJobs;
    if (!jobs) throw new ExportJobError('export_unavailable', 'Export jobs are unavailable');
    if (name === 'render_frames') return await renderFrames(backend, getTsHost, tsHost!, jobs, args);
    for (const field of ['job_id','filename']) if (args[field] !== undefined && (typeof args[field] !== 'string' || !args[field])) throw new ExportJobError('invalid_params',`${field} must be a nonempty string`);
    if (['cancel_export','retry_export'].includes(name) && typeof args.job_id !== 'string') throw new ExportJobError('invalid_params','job_id is required');
    const result = name === 'get_export_options' ? await jobs.options(args.preset_id) as Record<string,unknown>
      : name === 'start_export' ? await jobs.start(args)
      : name === 'get_export_status' ? null
      : name === 'retry_export' ? await jobs.retry(args.job_id as string, args.filename as string | undefined)
      : await jobs.cancel(args.job_id as string, { kind: 'agent', client: normalizeClientName(client) });
    // One shape whatever was asked: `{ job }`, the job named, else the active
    // or most recent one, null only when no job has run this session.
    if (name === 'get_export_status') {
      const id = typeof args.job_id === 'string' ? args.job_id : undefined;
      if (args.wait_s !== undefined) {
        if (!Number.isInteger(args.wait_s) || (args.wait_s as number) < 0 || (args.wait_s as number) > EXPORT_STATUS_MAX_WAIT_S) throw new ExportJobError('invalid_params', `wait_s must be a whole number of seconds from 0 to ${EXPORT_STATUS_MAX_WAIT_S}`);
        await jobs.waitForStateChange(id, (args.wait_s as number) * 1000);
      }
      const job = id ? jobs.status(id) : jobs.latest();
      const answer = { job: job === null ? null : exportWire(job, true) };
      return { content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer } as ServerResult;
    }
    const record = (name === 'get_export_options' ? result : exportWire(result, true)) ?? {job:null};
    // An export is where unchecked work would leave the app: audit the root
    // unless its last audit is still fresh, and report — never block, in
    // attended mode (spec H1-D6, Q10).
    if (name === 'start_export' && tsHost?.audits) {
      const snap = tsHost.actor.snapshot(), taste = tsHost.taste?.() ?? null
      if (tsHost.audits.summary(snap, snap.root_id, taste).state !== 'fresh') tsHost.audits.run(snap, snap.root_id, taste)
      ;(record as Record<string, unknown>).audit = tsHost.audits.summary(snap, snap.root_id, taste)
    }
    return {content:[{type:'text',text:JSON.stringify(record)}],structuredContent:record} as ServerResult;
  }
  if (tsHost?.agent && (name === 'begin_agent_session' || name === 'end_agent_session')) {
    try {
      // Both arms read their args through the tool's own parser, so a refusal
      // reads the same whichever path reaches the service, and answer with
      // the record they committed like every other mutator.
      let result: Record<string, unknown>
      const active = tsHost.agent.snapshot().session
      if (name === 'begin_agent_session') {
        const p = mcpDef('begin_agent_session').parseDedicated!(args)
        const session = tsHost.agent.begin(p.reason as string, { lock: p.lock as boolean | undefined, force: p.force as boolean })
        result = { ...session, locked: tsHost.agent.locked() }
        // A takeover says whose work it closed.
        if (active !== null && active.id !== session.id) result.taken_over = tsHost.agent.snapshot().sessions.find((x) => x.id === active.id) ?? active
      } else {
        mcpDef('end_agent_session').parseDedicated!(args)
        // A handoff is of checked work (spec H1-D6). Agents that never ran the
        // audit ignored a reported `never` (bench 2026-10-21), so the app runs
        // it here when the last one is not fresh. Hard or warning findings the
        // agent has not seen keep its session open and come back to it
        // (`ended: false`); the next call, at a fresh audit, ends the session
        // whatever it found.
        if (active !== null && tsHost.audits && tsHost.agent.currentCall()?.connection_id === active.connection_id) {
          const snap = tsHost.actor.snapshot(), taste = tsHost.taste?.() ?? null
          if (tsHost.audits.summary(snap, snap.root_id, taste).state !== 'fresh') {
            const check = tsHost.audits.run(snap, snap.root_id, taste)
            if (check.counts.hard + check.counts.warning > 0) return toolRecord(heldForAudit(check)) as ServerResult
          }
        }
        // Answer with the session that ended (null when none was active).
        tsHost.agent.end('agent')
        result = { ended: active === null ? null : tsHost.agent.snapshot().sessions.find((x) => x.id === active.id) ?? active }
        // The client's open tacks that no longer point where they were made
        // to — the agent's last chance to fix or resolve them. Omitted when none.
        const review = active === null ? [] : tsHost.agent.tacks.toReview(active.client)
        if (review.length) result.tacks_to_review = review
        // Whether the work was checked after its last change — the app's
        // account, not the agent's (spec H1-D6). Omitted with no session.
        if (active !== null && tsHost.audits) {
          const snap = tsHost.actor.snapshot()
          result.audit = tsHost.audits.summary(snap, snap.root_id, tsHost.taste?.() ?? null)
        }
      }
      return toolRecord(result) as ServerResult
    } catch (e) {
      if (e instanceof AgentServiceError) return toolErrorResult(e.toJson())
      return toolErrorResult(thrownToToolError(e, 'internal', name))
    }
  }
  // Tacks are runtime review state beside the agent activity, not project
  // state (ADR 0115): the host's store answers, and nothing reaches the actor.
  if (tsHost?.agent && TACK_TOOLS.has(name)) return runTackTool(tsHost.agent.tacks, name, args)
  if (tsHost?.audits && name === 'check_composition') {
    try {
      const p = mcpDef('check_composition').parseDedicated!(args)
      const snap = tsHost.actor.snapshot()
      const compositionId = (p.composition_id as string | null) ?? snap.root_id
      if (!snap.compositions[compositionId]) return toolErrorResult({ code: 'invalid_params', message: `no composition ${compositionId} — project://compositions lists them` })
      return toolRecord(tsHost.audits.run(snap, compositionId, tsHost.taste?.() ?? null, (p.range as [number, number] | null) ?? undefined) as unknown as Record<string, unknown>) as ServerResult
    } catch (e) {
      if (e instanceof McpArgError) return toolErrorResult(e.toJson())
      throw e
    }
  }
  if (tsHost && name === 'analyze_composition_shots') {
    try {
      return await analyzeCompositionShots(backend, getTsHost, tsHost, args, getVlm)
    } catch (e) {
      if (e instanceof McpArgError) return toolErrorResult(e.toJson())
      throw e
    }
  }
  if (name === 'read_project' && args.view === 'skill') {
    const p = mcpDef('read_project').parseDedicated!(args)
    return readSkillView(p.path as string) as unknown as ServerResult
  }
  if (tsHost?.agent && name === 'read_project' && args.view === 'tacks') {
    const p = mcpDef('read_project').parseDedicated!(args)
    return readTacksView(tsHost.agent.tacks, p.composition_id as string | null)
  }
  // The companion page's link is the host's, not the project's.
  if (name === OPEN_COMPANION) return runOpenCompanion(companionLink, args)
  if (tsHost) {
    // Opening swaps the actor's whole state and moves the editor with it, so
    // the host runs these, not the actor (`projectTools.ts`).
    if (PROJECT_TOOLS.has(name) && tsHost.projects) return runProjectTool(tsHost, name, args)
    // The session view lives in the host's activity service, not the actor, so
    // it is answered here — the same record `project://session` serves.
    if (name === 'read_project' && args.view === 'taste' && tsHost.taste) {
      return toolRecord(tsHost.taste() as unknown as Record<string, unknown>) as unknown as ServerResult
    }
    if (name === 'read_project' && args.view === 'session' && tsHost.agent) {
      return toolRecord(sessionView(tsHost)) as unknown as ServerResult
    }
    // The playhead is the editor's, not the actor's: the same record
    // `project://playhead` serves.
    if (name === 'read_project' && args.view === 'playhead') {
      mcpDef('read_project').parseDedicated!(args)
      try { return toolRecord(await readPlayhead(tsHost)) as unknown as ServerResult }
      catch (e) {
        if (e instanceof EditorNotReadyError) return toolErrorResult({ code: 'invalid_request', message: e.message, data: { error: e.variant } })
        throw e
      }
    }
    // The editor's interface is the editor's to describe and to point at.
    if (name === SHOW_WALKTHROUGH) return runShowWalkthrough(tsHost.editorUi, client, args)
    if (name === 'read_project' && args.view === 'ui') {
      mcpDef('read_project').parseDedicated!(args)
      try { return toolRecord(await readEditorUi(tsHost.editorUi)) as unknown as ServerResult }
      catch (e) {
        const refused = editorUiRefusal(e)
        if (refused) return toolErrorResult({ code: 'invalid_request', message: refused.message, data: { error: refused.variant } })
        throw e
      }
    }
    // Gathered from the host's stores (media files, Motif folders, fonts,
    // styles), not the actor: the same record `project://portability` serves.
    if (name === 'read_project' && args.view === 'portability') {
      mcpDef('read_project').parseDedicated!(args)
      const report = tsHost.portability()
      return report ? toolRecord(report as unknown as Record<string, unknown>) as unknown as ServerResult : noProjectOpenResult()
    }
    // The effects vocabulary is a catalog, not project state, so it is answered
    // here — the same record `effects://catalog` serves.
    if (name === 'read_project' && args.view === 'effects') {
      return toolRecord(effectsCatalogView()) as unknown as ServerResult
    }
    // The two picture views for a client without resources: served by the same
    // Rust reader `media://{id}/thumbnail` and `media://{id}/frame/{src_us}` use,
    // and answered as an IMAGE content block, which is what a model can look at.
    // A derivative not yet generated refuses with the reader's own hint.
    if (name === 'read_project' && (args.view === 'media_thumbnail' || args.view === 'media_frame')) {
      const p = mcpDef('read_project').parseDedicated!(args)
      const uri = p.view === 'media_frame' ? `media://${p.id as string}/frame/${p.src_us as number}` : `media://${p.id as string}/thumbnail`
      // The resource reader answers a missing id with the resource vocabulary
      // (`not_found`, which over tools means "no such tool"); as a tool call it
      // is a bad argument, and the reader's own sentence says which.
      // A derivative still being generated is not a bad id: it keeps the
      // reader's typed `DerivativeNotReady` and its retry hint.
      let res: ServerResult
      try { res = await handleReadResource(backend, () => tsHost, uri, getVlm) }
      catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        const data = (e as { data?: { error?: unknown } } | null)?.data
        if (data?.error === 'DerivativeNotReady') return toolErrorResult({ code: 'invalid_request', message, data })
        throw new McpArgError(message, 'id')
      }
      const first = (res as { contents?: Array<{ blob?: string; text?: string; mimeType?: string }> }).contents?.[0]
      if (first?.blob) return { content: [{ type: 'image', data: first.blob, mimeType: first.mimeType ?? 'image/jpeg' }] } as unknown as ServerResult
      return { content: [{ type: 'text', text: first?.text ?? '' }] } as unknown as ServerResult
    }
    if (route === 'ts') {
      const r = tsHost.mcpCall(name, JSON.stringify(args), client)
      if (!r.ok) {
        if (r.error.code === 'not_found') throw new UnknownToolError(name)
        return toolErrorResult(historyLockedRefusal(r.error, tsHost))
      }
      return r.result as unknown as ServerResult
    }
    if (route === 'hybrid') {
      tsHost.exportJobs?.assertWritable()
      const refused = await refuseBadArgs(backend, name, args)
      if (refused) return refused
      // Every commit the hybrid makes records as this call's agent: `by` rides
      // each synchronous dispatch, so a second hybrid in flight cannot cross it.
      const by = mcpActor(client)
      // An import answers its outcome over the committed media record; the
      // importer is the host's, so it joins imports of the same file in flight.
      // Every path is checked by name before any is imported, so a typo in
      // the fifth refuses the batch with nothing written; then one import per
      // path, in order, each answered with its pooled record.
      if (name === 'import_media') {
        const paths = args.paths as string[]
        if (new Set(paths).size !== paths.length) throw new McpArgError('paths names a file twice', 'paths')
        paths.forEach((p, i) => tsHost.mediaImporter.checkPath(p, `paths[${i}]`))
        const media: Array<Record<string, unknown>> = []
        for (const p of paths) media.push(importRecord(await tsHost.mediaImporter.ensureImported(p, { by }), tsHost.actor.snapshot()))
        return toolRecord({ media }) as unknown as ServerResult
      }
      // Native-compute → TS-write.
      const hybridActor = tsHost.hybridDeps.actor
      const deps = { ...tsHost.hybridDeps, actor: { ...hybridActor, dispatch: (c: string, a: Record<string, unknown>) => hybridActor.dispatch(c, a, by) } }
      return shapeHybridResult(await runHybrid(name, args, deps)) as unknown as ServerResult
    }
    if (route === 'motif') {
      // Catalog-read + authoring + install, served in TS. The raw value
      // is shaped to the Rust-faithful ToolResult (list_motifs strips html, etc.).
      // Its project commits record as this call's agent.
      const refused = await refuseBadArgs(backend, name, args)
      if (refused) return refused
      const raw = await tsHost.motifTool(name, args, mcpActor(client))
      return shapeMotifMcpResult(name, raw, args) as unknown as ServerResult
    }
    // Clip compute routes to 'rust', but the Rust core holds no state — the
    // slice is resolved here from the actor and forwarded.
    //
    // Two-slice compute (compare_frames) resolves BOTH nested { a, b } clip
    // slices. Kept separate from the single-slice call below, which reads a
    // top-level `layer_id`.
    if (name === 'analyze_audio' || name === 'analyze_rhythm') {
      const refused = await refuseBadArgs(backend, name, args)
      if (refused) return refused
      // Source analysis deliberately reaches the imported media outside any
      // layer trim; only the actor may supply the trusted media record.
      const media = tsHost.actor.snapshot().media_pool[args.media_id as string] ?? null
      const unheld = await refuseUnheldSources(tsHost, name, [media])
      if (unheld) return unheld
      return unwrapToolEnvelope(await backend.mcpCallTool(name, JSON.stringify({ ...args, media })), name)
    }
    if (TWO_SLICE_TOOLS.has(name)) {
      const refused = await refuseBadArgs(backend, name, args)
      if (refused) return refused
      const merged = resolveTwoSliceArgs(args, tsHost.actor.snapshot())
      const unheld = await refuseUnheldSources(tsHost, name, [(merged.a as { media?: unknown }).media, (merged.b as { media?: unknown }).media])
      if (unheld) return unheld
      return unwrapToolEnvelope(await backend.mcpCallTool(name, JSON.stringify(merged)), name)
    }
    if (name === 'analyze_clips') {
      const refused = await refuseBadArgs(backend, name, args)
      if (refused) return refused
      return analyzeClips(backend, tsHost, args)
    }
    if (name === 'transcribe_clip') {
      const refused = await refuseBadArgs(backend, name, args)
      if (refused) return refused
      return transcribeLayers(backend, tsHost, args, getSpeech, getVlm, peaksPathFor, compute)
    }
    if (CLIP_SLICE_TOOLS.has(name)) {
      const refused = await refuseBadArgs(backend, name, args)
      if (refused) return refused
      // Throws the SDK-shaped envelope error for the renderer's sake; the outer
      // catch maps its code back onto an `isError` result for the agent.
      return callClipComputeTool(backend, tsHost, name, args, getSpeech, getVlm, peaksPathFor, compute)
    }
    // route === 'rust' → fall through (other reads are served by the backend).
  }
  if (name === 'preview_motif') {
    const a = args as { motif_id: string; local_t_s: number[]; props?: unknown; expected_revision?: string; width?: number | null; height?: number | null; group?: 'project' | 'library' }
    // The schema check every motif tool runs: `motif_id` and 1–24 times
    // present and typed, an argument it does not take named, all together.
    const unknown = Object.keys(args).filter((k) => !PREVIEW_MOTIF_ARGS.has(k))
    if (unknown.length) return toolErrorResult({ code: 'invalid_params', message: `preview_motif does not take ${unknown.join(', ')}; it takes motif_id and local_t_s (1–24 seconds from the Motif's start), with optional group, props, width, height and expected_revision`, data: { field: unknown[0] } })
    const refused = await refuseBadArgs(backend, name, args)
    if (refused) return refused
    if (a.local_t_s.length < 1 || a.local_t_s.length > PREVIEW_MAX_FRAMES || a.local_t_s.some((t) => typeof t !== 'number' || !Number.isFinite(t) || t < 0))
      return toolErrorResult({ code: 'invalid_params', message: `preview_motif: local_t_s must be 1–${PREVIEW_MAX_FRAMES} non-negative seconds from the Motif's start, got ${JSON.stringify(a.local_t_s).slice(0, 80)}`, data: { field: 'local_t_s' } })
    const motifId = a.motif_id
    // The host the capture loads: the project's Motif by its id, the
    // library's under its library host.
    const host = a.group === 'library' ? libraryHost(motifId) : motifId
    // One Motif read: its manifest serves the canvas size and the props
    // defaults; an unknown id or one that cannot render is refused there,
    // naming it. A bare-core call (no host) has no store to ask: 480 is its
    // floor and the props go through as sent.
    let entry: { manifest: Manifest; revision: string } | undefined
    if (tsHost) {
      const read = tsHost.motifTool('read_motif', { motif_id: motifId, ...(a.group ? { group: a.group } : {}) }) as { manifest: Manifest | null; revision: string | null; status?: string; diagnostic?: string } | undefined
      if (!read) return toolErrorResult({ code: 'invalid_params', message: `unknown Motif id '${motifId}' — list_motifs reports the project's and the library's ids`, data: { error: 'MotifNotFound', id: motifId } })
      // Rendering runs its code: an untrusted Motif is refused before the
      // capture gate would be.
      if (read.status === 'untrusted' && read.revision) {
        const refusal = untrustedRefusal(motifId, read.revision)
        return toolErrorResult({ code: 'invalid_params', message: refusal.message, data: refusal.data })
      }
      if (read.diagnostic || !read.manifest || !read.revision) return toolErrorResult({ code: 'invalid_params', message: read.diagnostic ?? `Motif '${motifId}' cannot render`, data: { error: 'MotifUnavailable', id: motifId } })
      if (a.expected_revision && a.expected_revision !== read.revision) return toolErrorResult({ code: 'invalid_params', message: `Motif revision conflict: the current revision is ${read.revision}; preview without expected_revision, or read it again`, data: { error: 'RevisionConflict', current_revision: read.revision } })
      entry = { manifest: read.manifest, revision: read.revision }
    }
    // Props canonicalised against the manifest exactly as `add_layers` does:
    // missing keys take the schema defaults (a lower third previews WITH its
    // text), an unknown key is refused naming it.
    let props: Record<string, unknown> = (a.props ?? {}) as Record<string, unknown>
    if (entry) {
      try {
        props = canonicalizeProps(entry.manifest, a.props ?? null)
        const media = mediaPropProblem(entry.manifest.props_schema, props, tsHost?.actor.snapshot().media_pool ?? {})
        if (media) throw new MotifPropError(media)
      }
      catch (e) { if (e instanceof MotifPropError) return toolErrorResult({ code: 'invalid_params', message: `invalid props for '${motifId}': ${e.detail} — list_motifs reports its props_schema` }); throw e }
    }
    // meta.fps names the open project's root-composition rate, so a Motif
    // reading it renders the same frame an in-project capture would. No project
    // open → the fields stay unset and the capture falls back to 30.
    const snap = tsHost?.actor.snapshot()
    const rootFps = snap?.compositions?.[snap.root_id]?.fps
    // The page always renders at the Motif's own canvas, as a placed layer
    // does; width/height only bound each frame, which keeps the aspect ratio
    // (a smaller viewport would crop the page to its top-left corner, and
    // agents read that as a broken Motif). Upscaling stops at 2×. With no
    // bound a frame is 640 wide, as `render_frames` draws its sheet.
    const [canvasW, canvasH] = entry?.manifest.size ?? [a.width ?? 480, a.height ?? 480]
    const bounds = a.width == null && a.height == null ? { width: PREVIEW_FRAME_WIDTH, height: null } : { width: a.width ?? null, height: a.height ?? null }
    const fits = [bounds.width != null ? bounds.width / canvasW : null, bounds.height != null ? bounds.height / canvasH : null].filter((f): f is number => f !== null)
    const scale = Math.min(2, ...fits)
    const frames: Array<{ tSec: number; png: Uint8Array }> = []
    for (const tSec of a.local_t_s) {
      const b64 = await captureMotifPng({
        motifId: host, tSec, propsJson: JSON.stringify(props),
        width: canvasW, height: canvasH, scale, contentHash: entry?.revision ?? '',
        ...(rootFps ? { fpsNum: rootFps.num, fpsDen: rootFps.den } : {}),
      }, { priority: 'background' })
      frames.push({ tSec, png: new Uint8Array(Buffer.from(b64, 'base64')) })
    }
    const sheet = composeMotifSheet(frames)
    const image = [Math.round(canvasW * scale), Math.round(canvasH * scale)]
    const record = { motif_id: motifId, revision: entry?.revision, canvas: [canvasW, canvasH], image, local_t_s: a.local_t_s, sheet: { width: sheet.width, height: sheet.height, columns: sheet.columns } }
    return { content: [{ type: 'image', data: Buffer.from(sheet.png).toString('base64'), mimeType: 'image/png' }, { type: 'text', text: JSON.stringify(record) }] } as unknown as ServerResult
  }
  // Decided HERE, from the catalog this process advertises, rather than left to
  // the backend's `not_found` envelope: the name is known or it is not, and a
  // malformed request should not cost a native round trip to say so. A TS tool
  // is known even with no host (the bare-core forward the tests exercise).
  if (!MCP_TOOLS.has(name) && !(await rustCatalog(backend)).tools.some((t) => t.name === name)) throw new UnknownToolError(name)
  const refused = await refuseBadArgs(backend, name, args)
  if (refused) return refused
  // Spread last, so the selection is the user's whatever the caller sent.
  const forwarded = name === 'list_voices' ? { ...args, ...getVoiceover() } : args
  return unwrapToolEnvelope(await backend.mcpCallTool(name, JSON.stringify(forwarded)), name)
}

/** `HistoryLocked` with its holder, which only the host knows: the work
 *  session that took the lock. Its own connection is never refused (the lock
 *  exempts it), so the caller here is someone else, told to wait or ask the
 *  user — never to clear another session's lock. */
function historyLockedRefusal(err: McpToolErrorJson, tsHost: TsActorHost): McpToolErrorJson {
  const data = err.data as { error?: unknown; reason?: unknown } | undefined
  if (data?.error !== 'HistoryLocked' || !tsHost.agent) return err
  const holder = tsHost.agent.lockHolder()
  if (!holder) return err
  return { ...err, message: `${err.message} — the lock is held by ${holder.client} (connection ${holder.connection_id.slice(0, 8)}…); read_project { view: "session" } shows its work session`, data: { ...data, holder } }
}

/** `project://session` / `read_project { view: "session" }`: who holds the work
 *  session, so an agent refused with `AgentSessionBusy` can see the holder, its
 *  reason and its age before deciding to wait or to take over. `sessions` is the
 *  recent history the panel keeps; `lock_reason` is the history lock. `project`
 *  is the project the user has open (null on the start screen), with the Recents
 *  list and default parent folder `open_project` / `create_project` draw on.
 *  `project.trusted` says whether the user trusts its folder here (ADR 0182);
 *  `motifs` names the open project's Motifs that cannot render, an untrusted
 *  one with the revision its folder holds; `fonts.missing` the families
 *  its layers ask for that resolve nowhere (ADR 0176). The resource defs
 *  themselves live in `hostResources.ts`. */
export function sessionView(host: Pick<TsActorHost, 'agent'> & Partial<Pick<TsActorHost, 'projectStatus' | 'unavailableMotifs' | 'missingFonts'>>): Record<string, unknown> {
  const snap = host.agent.snapshot()
  const unavailable = host.unavailableMotifs?.() ?? []
  const motifs = (status: 'missing' | 'invalid') => unavailable.filter(m => m.status === status).map(({ motif_id, diagnostic }) => ({ motif_id, diagnostic }))
  const untrusted = unavailable.filter(m => m.status === 'untrusted').map(({ motif_id, revision, diagnostic }) => ({ motif_id, revision: revision ?? null, diagnostic }))
  return {
    active: snap.session, sessions: snap.sessions.slice(-10), lock_reason: snap.lock_reason,
    ...(host.projectStatus ? host.projectStatus() : {}),
    motifs: { missing: motifs('missing'), invalid: motifs('invalid'), untrusted },
    fonts: { missing: host.missingFonts?.() ?? [] },
  }
}

/** `project://playhead` / `read_project { view: "playhead" }` (`playheadView.ts`).
 *  A host built without the editor's reader has no editor to ask. */
function readPlayhead(tsHost: TsActorHost): Promise<Record<string, unknown>> {
  return tsHost.playhead ? tsHost.playhead() : Promise.reject(new EditorNotReadyError())
}

/** A still's thumbnail, 640 px wide, as base64 JPEG; null where Electron's
 *  decoder cannot read it (or outside Electron). */
async function stillThumbnail(file: string): Promise<string | null> {
  try {
    const { nativeImage } = await import('electron')
    const img = nativeImage?.createFromPath(file)
    if (!img || img.isEmpty()) return null
    const { width } = img.getSize()
    return (width > 640 ? img.resize({ width: 640, quality: 'good' }) : img).toJPEG(85).toString('base64')
  } catch { return null }
}

/** ReadResource routing (tsHost present): project:// state views served in TS from
 *  the actor (sole state owner); the Rust-compute resources (project://compiled,
 *  media://*, composition://meter) forwarded to the backend with an injected
 *  slice. */
export async function handleReadResource(
  backend: Backend,
  getTsHost: () => TsActorHost | null,
  uri: string,
  getVlm: VlmProvider = NO_VLM,
): Promise<ServerResult> {
  // The skill is the app's, not the project's: no project gate, no host needed.
  if (isSkillUri(uri)) return readSkillResource(uri) as unknown as ServerResult
  const tsHost = getTsHost()
  if (tsHost) {
    if (uri === 'project://session' && tsHost.agent) {
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(sessionView(tsHost), null, 2) }] } as unknown as ServerResult
    }
    if (uri === 'project://taste' && tsHost.taste) {
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(tsHost.taste(), null, 2) }] } as unknown as ServerResult
    }
    if (uri === 'effects://catalog') {
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(effectsCatalogView(), null, 2) }] } as unknown as ServerResult
    }
    if (uri === 'motifs://current') {
      const raw = tsHost.motifTool('list_motifs', { group: 'project' }) as Array<Record<string, unknown>>
      const list = raw.map(agentMotifRow)
      return { contents: [{ uri: 'motifs://current', mimeType: 'application/json', text: JSON.stringify(list) }] } as unknown as ServerResult
    }
    // A resource read has no isError slot, so the start-screen refusal is the
    // protocol error, with the same text the tools answer.
    if (noProjectOpen(tsHost) && !APP_SCOPE_RESOURCES.has(uri)) throw new McpError(ErrorCode.InvalidRequest, NO_PROJECT_OPEN_MESSAGE)
    if (tsHost.agent && isTacksUri(uri)) return readTacksResource(tsHost.agent.tacks, uri)
    if (uri === 'project://portability') {
      // A close racing the read: the same refusal as the gate above.
      const report = tsHost.portability()
      if (!report) throw new McpError(ErrorCode.InvalidRequest, NO_PROJECT_OPEN_MESSAGE)
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(report, null, 2) }] } as unknown as ServerResult
    }
    if (uri === 'project://playhead') {
      try { return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(await readPlayhead(tsHost), null, 2) }] } as unknown as ServerResult }
      catch (e) {
        if (e instanceof EditorNotReadyError) throw new McpError(ErrorCode.InvalidRequest, e.message, { error: e.variant })
        throw e
      }
    }
    if (uri === 'project://ui') {
      try { return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(await readEditorUi(tsHost.editorUi), null, 2) }] } as unknown as ServerResult }
      catch (e) {
        const refused = editorUiRefusal(e)
        if (refused) throw new McpError(ErrorCode.InvalidRequest, refused.message, { error: refused.variant })
        throw e
      }
    }
    const served = serveProjectResource(uri, tsHost.actor)
    if (served) return served
    // A still has no thumbnail job (thumbnails are a video derivative), so its
    // thumbnail is the picture itself, scaled down here; the ffmpeg frame read
    // is the fallback, since its fast seek reads no frame from some JPEGs.
    const still = /^media:\/\/([^/]+)\/thumbnail$/.exec(uri)
    const stillItem = still ? tsHost.actor.snapshot().media_pool[still[1]!] : undefined
    if (still && stillItem?.kind === 'Image') {
      const jpeg = await stillThumbnail(stillItem.path_abs)
      if (jpeg) return { contents: [{ uri, mimeType: 'image/jpeg', blob: jpeg }] } as unknown as ServerResult
      const res = await handleReadResource(backend, getTsHost, `media://${still[1]!}/frame/0`, getVlm) as unknown as { contents?: Array<Record<string, unknown>> }
      return { ...res, contents: (res.contents ?? []).map((c) => ({ ...c, uri })) } as unknown as ServerResult
    }
    // project://compiled / media://* / composition://meter stay Rust compute —
    // inject the project / MediaItem / nothing the stateless reader now needs.
    const vlm = getVlm()
    const injection = buildResourceInjection(uri, tsHost.actor.snapshot(), vlm.config, {
      language: vlm.language,
      fps: vlm.fps,
      focus: vlm.focus,
      // The preference too, and for the same reason the other three ride along:
      // the backend it resolves and that backend's model label are hashed into
      // the description cache key, so a read that walked the plain availability
      // order would answer out of a view no gesture ever writes.
      preferred: vlm.preferred,
    })
    return unwrap(await backend.mcpReadResource(uri, injection)) as ServerResult
  }
  return unwrap(await backend.mcpReadResource(uri)) as ServerResult
}

/** Collect the `ChangeEvent`s one MCP call commits, so its log row can carry the
 *  change summary the history panel renders instead of the mechanical tool name.
 *  The window is opened and closed by `withLog`, which owns the timing that makes
 *  it exclusive.
 *
 *  `close()` unsubscribes FIRST, so a throw while folding the row still ends the
 *  collection. Several commits fold to the LAST summary plus a count: the row is
 *  one line, and the last change is the one the call ended on.
 *
 *  The label key is read back out of history rather than widened onto
 *  `ChangeEvent`, which would ripple through `mapChangeEvent` into the renderer
 *  bridge for no gain. Matched by `op_id`, never by position: a commit that never
 *  reaches history — `undo`, `restore_checkpoint` and the rest of
 *  `broadcastUnrecorded` — must not borrow the key of whatever sits on top of the
 *  stack. Those legitimately have no key and carry their summary text alone. */
function openCommitWindow(actor: ActorHandle): McpCommitWindow {
  const collected: ChangeEvent[] = []
  const stopCollecting = actor.subscribe((e) => { collected.push(e) })
  return {
    close: () => {
      stopCollecting()
      const last = collected[collected.length - 1]
      if (last === undefined) return null
      const recorded = actor.historyView(1).ops.find((o) => o.op_id === last.op_id)
      const row: McpRowSummary = { message: last.summary, commits: collected.length }
      if (recorded?.label_key !== undefined) row.i18n_key = recorded.label_key
      if (recorded?.label_args !== undefined) row.i18n_args = recorded.label_args
      return row
    },
  }
}

/** One media frame as a `data:` URL the renderer can put straight in an `img`
 *  src, read through the SAME `media://{id}/frame/{src_us}` resource an agent
 *  reads: Rust extracts the frame once and caches it per `(file_hash, t_us)`,
 *  so the shot-review surface's cover frames cost one extract each however
 *  often they are re-shown.
 *
 *  Exported for the renderer's frame channel (`index.ts`), the way
 *  `callClipComputeTool` is — a second extraction call site would be a second
 *  cache key convention waiting to disagree with this one.
 *
 *  `t_us` is truncated because the resource path parses an integer; a
 *  fractional microsecond would be refused as a malformed URI rather than
 *  rounded. */
/** `render_frames`: export-path stills of the root, at given times or sampled
 *  over beats' spans (`frameSamples.ts`), as images plus what each shows. */
async function renderFrames(backend: Backend, getTsHost: () => TsActorHost | null, tsHost: TsActorHost, jobs: NonNullable<TsActorHost['exportJobs']>, args: Record<string, unknown>): Promise<ServerResult> {
  const times = args.t_us, ids = args.layer_ids
  if ((times === undefined) === (ids === undefined)) throw new ExportJobError('invalid_params', 'Pass exactly one of t_us or layer_ids')
  const width = args.width === undefined ? 640 : args.width
  if (!Number.isInteger(width) || (width as number) < 160 || (width as number) > 1920) throw new ExportJobError('invalid_params', 'width must be an integer from 160 to 1920')
  const sheet = args.sheet === undefined ? true : args.sheet
  if (typeof sheet !== 'boolean') throw new ExportJobError('invalid_params', 'sheet must be a boolean')
  const without = args.without
  if (without !== undefined && (!Array.isArray(without) || without.length !== 1 || without[0] !== 'effects')) throw new ExportJobError('invalid_params', 'without must be ["effects"]: effects are the one thing render_frames can skip')
  let samples: Array<{ t_us: number; layer_id?: string; why?: string }>
  if (ids !== undefined) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 12 || ids.some((x) => typeof x !== 'string' || !x)) throw new ExportJobError('invalid_params', 'layer_ids must be 1 to 12 layer ids')
    const snap = tsHost.actor.snapshot()
    const root = snap.compositions[snap.root_id]!
    const media = new Set(root.tracks.filter((t) => t.role === 'ARoll').flatMap((t) => t.layers).map((l) => (l.params.kind === 'VideoClip' ? l.params.media : null)).filter((m): m is string => !!m))
    const shots = new Map<string, number[] | null>()
    for (const m of media) {
      const res = await handleReadResource(backend, getTsHost, `media://${m}/analysis`).catch(() => null)
      const text = (res as { contents?: Array<{ text?: string }> } | null)?.contents?.[0]?.text
      try { shots.set(m, text ? (JSON.parse(text) as { shots?: Array<{ src_start_us: number }> }).shots?.map((s) => s.src_start_us) ?? null : null) } catch { shots.set(m, null) }
    }
    try { samples = beatSamples(snap, ids as string[], (m) => shots.get(m) ?? null) } catch (e) { throw new ExportJobError('invalid_params', (e as Error).message) }
  } else {
    if (!Array.isArray(times) || !times.length || times.length > 24 || times.some((t) => !Number.isInteger(t) || (t as number) < 0)) throw new ExportJobError('invalid_params', 't_us must be 1 to 24 non-negative integers')
    samples = (times as number[]).map((t_us) => ({ t_us }))
  }
  const r = await jobs.renderStills({ times_us: samples.map((s) => s.t_us), width: width as number, sheet, ...(without ? { without: ['effects'] as ['effects'] } : {}) })
  const near = (t: number) => samples.reduce((best, s) => (Math.abs(s.t_us - t) < Math.abs(best.t_us - t) ? s : best), samples[0]!)
  const frames = r.frames.map((f) => { const s = near(f.t_us); return { t_us: f.t_us, ...(s.layer_id ? { layer_id: s.layer_id, why: s.why } : {}) } })
  const b64 = (u: Uint8Array) => Buffer.from(u.buffer, u.byteOffset, u.byteLength).toString('base64')
  const images = r.sheet ? [{ type: 'image', data: b64(r.sheet.jpeg), mimeType: 'image/jpeg' }] : r.frames.map((f) => ({ type: 'image', data: b64(f.jpeg!), mimeType: 'image/jpeg' }))
  // With `without`, `omitted` always answers: what was skipped on some frame
  // (each one labelled on the sheet), or [] when none held it.
  const omitted = without ? [...new Set(r.frames.flatMap((f) => f.omitted ?? []))] : undefined
  const record = { frames, ...(omitted ? { omitted } : {}), ...(r.sheet ? { sheet: { width: r.sheet.width, height: r.sheet.height, columns: Math.min(4, frames.length) } } : {}) }
  return { content: [...images, { type: 'text', text: JSON.stringify(record) }] } as unknown as ServerResult
}

/** `analyze_composition_shots`: the composition's shots (`compositionShots.ts`)
 *  over each source's cached shot list, with cached description text and, on
 *  request, one sheet of source frames. Reads only: a source with no shot
 *  report yet is scanned through `media://{id}/analysis`, the default-params
 *  report `analyze_clips` and `render_frames` share. */
async function analyzeCompositionShots(backend: Backend, getTsHost: () => TsActorHost | null, tsHost: TsActorHost, args: Record<string, unknown>, getVlm: VlmProvider): Promise<ServerResult> {
  const p = mcpDef('analyze_composition_shots').parseDedicated!(args)
  const snap = tsHost.actor.snapshot()
  const compositionId = (p.composition_id as string | null) ?? snap.root_id
  const comp = snap.compositions[compositionId]
  if (!comp) return toolErrorResult({ code: 'invalid_params', message: `no composition ${compositionId} — project://compositions lists them` })
  const videos = new Set<string>()
  for (const t of comp.tracks) if (t.enabled) for (const l of t.layers) if (l.enabled && l.params.kind === 'VideoClip') videos.add(l.params.media)
  const shotLists = new Map<string, SourceShotSpan[] | null>()
  const unscanned: Array<{ media_id: string; reason: string }> = []
  for (const m of videos) {
    try {
      const res = await handleReadResource(backend, getTsHost, `media://${m}/analysis`)
      const text = (res as { contents?: Array<{ text?: string }> }).contents?.[0]?.text
      shotLists.set(m, text ? (JSON.parse(text) as { shots: SourceShotSpan[] }).shots : null)
    } catch (e) {
      shotLists.set(m, null)
      unscanned.push({ media_id: m, reason: e instanceof Error ? e.message : String(e) })
    }
  }
  let shots: Array<CompositionShot & { description?: string }> = compositionShots(snap, compositionId, (m) => shotLists.get(m) ?? null)
  const range = p.range as [number, number] | null
  if (range) shots = shots.filter((s) => s.t_end_us > range[0] && s.t_start_us < range[1])
  // Cached text only: a shot description where one covers the window, else
  // the clip description's best segment.
  const described = new Map<string, Array<{ src_start_us: number; src_end_us: number; text: string }>[]>()
  for (const m of new Set(shots.filter((s) => s.kind === 'video').map((s) => s.media_id!))) {
    const views: Array<{ src_start_us: number; src_end_us: number; text: string }>[] = []
    for (const purpose of ['shot', 'clip'] as const) {
      const view = await readMediaDescription(backend, getTsHost, m, getVlm, purpose).catch(() => null) as { segments?: Array<{ src_start_us: number; src_end_us: number; text: string }> } | null
      views.push(view?.segments ?? [])
    }
    described.set(m, views)
  }
  for (const s of shots) {
    if (s.kind !== 'video') continue
    const text = (described.get(s.media_id!) ?? []).map((segs) => bestSegmentText(segs, s.src_start_us!, s.src_end_us!)).find((t) => t !== null)
    if (text) s.description = text
  }
  const record: Record<string, unknown> = { composition_id: compositionId, shots, durations: shotDurations(shots.filter((s) => s.kind !== 'gap').map((s) => s.duration_us)) }
  if (unscanned.length) record.unscanned = unscanned
  if (!p.sheet) return toolRecord(record) as ServerResult
  const from = p.sheet_from as number
  if (!shots.some((s) => s.index >= from)) return toolErrorResult({ code: 'invalid_params', message: `sheet_from ${from} is past the last shot answered (${shots.length ? shots[shots.length - 1]!.index : 'none'})`, data: { error: 'InvalidArgument', field: 'sheet_from' } })
  // Whole shots up to the sheet's cells, as `analyze_clips` pages.
  const page: CompositionShot[] = [], skipped: number[] = [], cells: Array<{ media: unknown; src_us: number; label: string }> = []
  let next: number | null = null
  for (const s of shots) {
    if (s.index < from) continue
    const mine = sheetCells(s).filter((c) => snap.media_pool[c.media_id])
    if (!mine.length) { if (next === null) skipped.push(s.index); continue }
    if (page.length && cells.length + mine.length > SHEET_MAX_CELLS) { next = s.index; break }
    page.push(s)
    for (const c of mine) cells.push({ media: snap.media_pool[c.media_id], src_us: c.src_us, label: c.label })
  }
  if (!page.length) return toolRecord({ ...record, sheet: { shown: [], skipped } }) as ServerResult
  const sheet = JSON.parse(await backend.composeFrameSheet(JSON.stringify(cells))) as { jpeg: string; width: number; height: number; columns: number }
  record.sheet = { shown: page.map((s) => s.index), ...(skipped.length ? { skipped } : {}), ...(next !== null ? { next_from: next } : {}), width: sheet.width, height: sheet.height, columns: sheet.columns }
  return { content: [{ type: 'image', data: sheet.jpeg, mimeType: 'image/jpeg' }, { type: 'text', text: JSON.stringify(record) }] } as unknown as ServerResult
}

export async function readMediaFrameDataUrl(
  backend: Backend,
  getTsHost: () => TsActorHost | null,
  mediaId: string,
  tUs: number,
): Promise<string> {
  const uri = `media://${mediaId}/frame/${Math.trunc(tUs)}`
  const res = await handleReadResource(backend, getTsHost, uri)
  const content = (res as { contents?: Array<{ blob?: string; mimeType?: string }> }).contents?.[0]
  if (typeof content?.blob !== 'string') throw new Error(`${uri} returned no image`)
  return `data:${content.mimeType ?? 'image/jpeg'};base64,${content.blob}`
}

/** The two refusals `media://{id}/description` answers with when the DEFAULT
 *  view simply holds nothing: no description has been computed at that key yet,
 *  or no engine is configured to have computed one. Both mean "not described" to
 *  a reader, which is why `readMediaDescription` folds them into `null` instead
 *  of throwing — a Panel column has one empty state, and a backend that is not
 *  set up is the describe dialog's news to break, not a shot row's.
 *
 *  Matched on the leading phrase and unanchored: the media id and the backend
 *  tag are interpolated into both sentences, and the resource errors are prose
 *  with no structured code to key on. Every OTHER failure — an unknown media id,
 *  an unreadable cache file — still throws, because those are real. */
const NOT_DESCRIBED = /no description computed yet for media|no video-understanding backend/

/** The cached description for one source under the view the app's settings name
 *  — the resolver's backend at the configured sampling, focus and UI language —
 *  or `null` when nothing is cached there, read through the SAME
 *  `media://{id}/description` or `media://{id}/shot-description` resource an agent reads.
 *
 *  Exported for the renderer's description channel (`index.ts`), the way
 *  `readMediaFrameDataUrl` is. This resource serves ONE view, and the injection
 *  is what makes it the right one: the same provider fills the tool's omitted
 *  view arguments, so what a gesture writes is what a Panel reopened in a later
 *  session finds.
 *
 *  `getVlm` is not optional here as it is on the frame read: the resource needs
 *  the merged backend config to resolve which backend's cache key to look
 *  under, and an empty config would report every source as undescribed. */
export async function readMediaDescription(
  backend: Backend,
  getTsHost: () => TsActorHost | null,
  mediaId: string,
  getVlm: VlmProvider,
  purpose: import('../../shared/description').DescriptionPurpose = 'clip',
): Promise<unknown | null> {
  const uri = `media://${mediaId}/${purpose === 'shot' ? 'shot-description' : 'description'}`
  let res: ServerResult
  try {
    res = await handleReadResource(backend, getTsHost, uri, getVlm)
  } catch (err) {
    if (NOT_DESCRIBED.test(String(err))) return null
    throw err
  }
  const content = (res as { contents?: Array<{ text?: string }> }).contents?.[0]
  if (typeof content?.text !== 'string') throw new Error(`${uri} returned no body`)
  return JSON.parse(content.text)
}

/** `withLog`'s `observe` seam for one session: which tools' commits may be
 *  attributed to their call, and the actor to watch for them.
 *
 *  Only the `'ts'` route qualifies, and by ROUTE rather than by tool name: it is
 *  the only route that commits inside `handleCallTool`'s synchronous prefix. The
 *  `async` hybrids are excluded because two overlapping ones would each see the
 *  other's commit, and a row attributed to the wrong tool is worse than a
 *  mechanical one. Exported for the gate, which drives the same predicate the
 *  session does rather than a copy of it. */
export function mcpCommitObserver(getTsHost: () => TsActorHost | null): (tool: string) => McpCommitWindow | null {
  return (tool: string) => {
    if (routeMcpTool(tool) !== 'ts') return null
    // No host and even a 'ts' tool is forwarded to the backend, where there is
    // no actor to watch.
    const tsHost = getTsHost()
    return tsHost ? openCommitWindow(tsHost.actor) : null
  }
}

/** The phase hook for the Activity row of the call running in this async
 *  context: captured now, because the phases arrive from a native event, far
 *  outside it. Heartbeats change nothing a row shows. */
function activityPhase(getTsHost: () => TsActorHost | null): ComputeCaller['onPhase'] {
  const agent = getTsHost()?.agent
  const activity = agent?.currentCall?.()?.activity_id
  if (!agent || !activity) return undefined
  return (job, cause) => {
    if (cause !== 'heartbeat') agent.setCompute(activity, { job_id: job.job_id, phase: job.phase, phase_since: job.phase_since })
  }
}

/** The injectable seams of one MCP session. An options bag rather than trailing
 *  positionals: `log` is the fourth and every one of them is optional, and each
 *  omitted seam must keep the behaviour it had before it existed. */
export interface McpServerOptions {
  connectionId?: string
  /** A call of this session named the host session it runs in (`_meta`): what
   *  the inbox matches that host's hooks by (ADR 0193). */
  onHostSession?: (session: string) => void
  /** What `initialize` reports as the server version. `startMcpHost` injects
   *  `app.getVersion()`, which is package.json's — this file stays
   *  Electron-free so Vitest can load it, so the real value can only arrive as
   *  a seam. Absent (tests, a direct `buildMcpServer`) reports `0.0.0-dev`. */
  version?: string
  getTsHost?: () => TsActorHost | null
  getSpeech?: SpeechProvider
  getVlm?: VlmProvider
  getVoiceover?: VoiceoverProvider
  /** Resolves a subject Audio layer to the baked peaks file `detect_pauses`
   *  must read. Omitted → the raw media peaks, the pre-bake behaviour. */
  peaksPathFor?: PeaksPathProvider
  /** LogBus emit + workspace identity for the six request handlers. Omitted →
   *  no rows at all, which is what a `buildMcpServer` without a bus wants.
   *
   *  `observe` is not the caller's to set — the session builds it below from its
   *  own routing table and actor — so it is typed out rather than left as a knob
   *  that would be accepted and silently overwritten. */
  log?: Omit<McpLogDeps, 'observe'>
  /** Renders `preview_motif`'s frames. Omitted → every preview is refused as
   *  `closed`. */
  captureMotifPng?: MotifPngCapture
  /** The companion page's link, key included, that `open_side_preview` answers
   *  with; `startMcpHost` builds it from its own URL. Omitted → refused. */
  companionLink?: string
}

export function buildMcpServer(backend: Backend, opts: McpServerOptions = {}): Server {
  const getTsHost = opts.getTsHost ?? (() => null)
  const getSpeech = opts.getSpeech ?? NO_SPEECH
  const getVlm = opts.getVlm ?? NO_VLM
  const getVoiceover = opts.getVoiceover ?? NO_VOICEOVER
  const peaksPathFor = opts.peaksPathFor ?? NO_PEAKS_PATH
  const captureMotifPng = opts.captureMotifPng ?? NO_MOTIF_CAPTURE
  // `observe` is the session's to supply, not the caller's: it is the one log
  // seam that needs the routing table and the actor. An un-instrumented build
  // gets no window at all — nothing would read it, and the subscribe/unsubscribe
  // per call would be pure churn.
  const log: McpLogDeps = opts.log ? { ...opts.log, observe: mcpCommitObserver(getTsHost) } : NO_MCP_LOG
  // `instructions` rides on `initialize`: the ten-line etiquette every client
  // reads before its first call (`instructions.ts`), closed by the version a
  // skill copy must match. `version` is the app's (`app.getVersion()` in
  // `mcp/index.ts`); a bare `electron.exe out/main` dev launch reports
  // Electron's, since there is no package.json in that path.
  const version = opts.version ?? '0.0.0-dev'
  const server = new Server(
    { name: 'weftcut', version },
    { capabilities: { tools: {}, resources: { listChanged: true }, prompts: {} }, instructions: mcpInstructions(version) },
  )
  // One Server per session (`mcp/index.ts`), so this closure resolves to the
  // client that opened *this* session — `undefined` until it has initialized.
  const clientInfo = (): { name: string; version?: string } | undefined => server.getClientVersion()

  const connectionId = opts.connectionId ?? randomUUID()
  // Read or write is the catalog's own `readOnlyHint` — the one statement of
  // the split, so the agent panel's read rows and the annotations a
  // client sees cannot disagree. A non-tool method (a list, a resource read)
  // is a read by nature; a tool name the catalog does not know is logged as an
  // operation and refused as unknown by the dispatcher. Resolved on the first
  // tracked call, not at build: a host without an agent service never asks.
  const track: typeof withLog = (method, handler, deps, client) => withLog(method, async (req, extra) => {
    const service = getTsHost()?.agent
    if (!service) return handler(req, extra)
    const params = (req.params ?? {}) as Record<string, unknown>
    const tool = method === 'tools/call' ? String(params.name ?? '') : method
    const read = method !== 'tools/call' || (await readOnlyTools(backend)).has(tool)
    return service.run(connectionId, clientInfo()?.name ?? 'MCP', tool,
      method === 'tools/call' ? params.arguments ?? {} : params, read, () => handler(req, extra))
  }, deps, client)

  // Every handler goes through withLog: the funnel is what keeps a newly added
  // tool logged with nothing to remember. See `docs/status-log.md`.
  server.setRequestHandler(ListToolsRequestSchema, track('tools/list', async () => {
    const rust = (await rustCatalog(backend)).tools
    return { tools: mergeMcpCatalog(rust, [...MCP_TOOL_DEFS, ...MOTIF_TOOL_DEFS, ...EXPORT_TOOL_DEFS]) } as unknown as ServerResult
  }, log, clientInfo))
  // A clip-compute call also gets its registry caller (ADR 0121), built here
  // because only this closure holds the session: its transport is what tells a
  // cancel from a disconnect, and its activity row is the one the phases go to.
  // Synchronous, so the LANDMINE in `handleCallTool` holds.
  const callTool = track('tools/call', async (req: CallToolRequest, extra: unknown) => {
    const name = req.params.name
    const client = clientInfo()?.name
    const compute = COMPUTE_TOOLS.has(name)
      ? mcpComputeCaller({ extra, client: client ?? 'MCP', closed: () => server.transport === undefined, onPhase: activityPhase(getTsHost) })
      : undefined
    return handleCallTool(backend, getTsHost, name, (req.params.arguments ?? {}) as Record<string, unknown>, getSpeech, getVlm, peaksPathFor, client, compute, captureMotifPng, opts.companionLink ?? null, getVoiceover)
  }, log, clientInfo)
  server.setRequestHandler(CallToolRequestSchema, (req: CallToolRequest, extra: unknown) => {
    const session = hostSessionOf(req.params._meta)
    if (session !== null) opts.onHostSession?.(session)
    return callTool(req, extra)
  })
  server.setRequestHandler(ListResourcesRequestSchema, track('resources/list', async () => {
    const cat = await rustCatalog(backend)
    const tsHost = getTsHost()
    const media = tsHost && !noProjectOpen(tsHost) ? mediaResourceDefs(tsHost.actor.snapshot().media_pool) : []
    return { resources: [...mergeMcpResources(cat.resources, [...MOTIF_RESOURCE_DEFS, ...HOST_RESOURCE_DEFS]), ...skillResourceDefs(), ...media] } as unknown as ServerResult
  }, log, clientInfo))
  server.setRequestHandler(ListResourceTemplatesRequestSchema, track('resources/templates/list', async () => {
    return { resourceTemplates: HOST_RESOURCE_TEMPLATES } as unknown as ServerResult
  }, log, clientInfo))
  server.setRequestHandler(ReadResourceRequestSchema, track('resources/read', async (req: ReadResourceRequest) =>
    handleReadResource(backend, getTsHost, req.params.uri, getVlm),
  log, clientInfo))
  server.setRequestHandler(ListPromptsRequestSchema, track('prompts/list', async () => {
    return { prompts: JSON.parse(await backend.mcpListPrompts()) } as unknown as ServerResult
  }, log, clientInfo))
  server.setRequestHandler(GetPromptRequestSchema, track('prompts/get', async (req: GetPromptRequest) => {
    return unwrap(
      await backend.mcpGetPrompt(req.params.name, JSON.stringify(req.params.arguments ?? {})),
    ) as ServerResult
  }, log, clientInfo))

  return server
}
