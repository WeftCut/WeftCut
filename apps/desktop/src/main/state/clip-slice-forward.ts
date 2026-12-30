import type { Layer, MediaItem, Project } from './model'
import { eachLayer } from './model'
import { playsNoSoundError, resolvePauseSubject } from './pauseSubject'
import { missingDerivativeState } from './derivative-jobs'

/** MCP clip compute tools whose Rust handler takes one layer + its MediaItem
 *  (the `resolve_clip_audio_source` / `resolve_clip_video_source` inputs) as an
 *  injected slice; the TS actor (the sole state owner) resolves and forwards it.
 *  `detect_pauses` / `transcribe_clip` / `extract_clip_audio` read the layer's
 *  audio; `describe_clip` reads its video frames. `analyze_clips` names a list
 *  of videos and takes one slice per item from `resolveClipsArgs`.
 *
 *  `detect_pauses` takes its slice from `resolvePauseComputeArgs` below rather
 *  than from `resolveClipSliceArgs`: it is the one tool whose slice is not the
 *  named layer (spec Decision 1). */
export const CLIP_SLICE_TOOLS: ReadonlySet<string> = new Set([
  'detect_pauses', 'transcribe_clip', 'describe_clip', 'extract_clip_audio',
])

/** The clip tools that read the audio that PLAYS (docs/mcp.md, the audio
 *  subject rule): a VideoClip is read through the Audio member of its link,
 *  as `detect_pauses` reads it, so words, pauses and an extracted WAV all
 *  describe one stream — a slipped J/L-cut partner included. */
export const HEARD_SLICE_TOOLS: ReadonlySet<string> = new Set(['transcribe_clip', 'extract_clip_audio'])

/** Resolve a heard-audio tool's slice: the SUBJECT Audio layer (named in
 *  `layer_id`, so the answer's ids and mapping are the layer that was read) and
 *  its media. A missing layer injects nulls for Rust's not-found refusal; a
 *  layer that plays nothing is refused here, in the pause tools' words. */
export function resolveHeardSliceArgs(
  name: string,
  args: Record<string, unknown>,
  snapshot: Pick<Project, 'compositions' | 'media_pool'>,
): Record<string, unknown> {
  const layerId = (args as { layer_id?: string }).layer_id ?? ''
  const resolved = resolvePauseSubject(layerId, snapshot)
  if (!resolved.ok) {
    if (resolved.reason === 'plays_no_sound') throw playsNoSoundError(name, layerId, snapshot)
    return { ...args, layer: null, media: null }
  }
  const { subject } = resolved
  const mediaId = subject.params.kind === 'Audio' ? subject.params.media : null
  return { ...args, layer_id: subject.id, layer: subject, media: mediaId ? snapshot.media_pool[mediaId] ?? null : null }
}

/** MCP clip compute tools shaped `{ a:{layer_id,src_us}, b:{layer_id,src_us} }` —
 *  TWO nested clip slices, not a top-level `layer_id`, so they can't ride
 *  `CLIP_SLICE_TOOLS`. `compare_frames` compares one frame from each side. */
export const TWO_SLICE_TOOLS: ReadonlySet<string> = new Set(['compare_frames'])

/** Resolve one layer id to its `{ layer, media }` slice from the actor snapshot.
 *  The MediaItem comes from the layer's params (VideoClip / Audio carry a `media`
 *  id). Missing layer/media → `null` — the Rust handler owns the structured
 *  not-found / not-analyzable error (single source of truth). */
function resolveLayerSlice(
  layerId: string,
  snapshot: Pick<Project, 'compositions' | 'media_pool'>,
): { layer: Layer | null; media: MediaItem | null } {
  let layer: Layer | null = null
  for (const e of eachLayer(snapshot)) if (e.layer.id === layerId) { layer = e.layer; break }
  const mediaId =
    layer && (layer.params.kind === 'VideoClip' || layer.params.kind === 'Audio')
      ? layer.params.media
      : null
  const media: MediaItem | null = mediaId ? snapshot.media_pool[mediaId] ?? null : null
  return { layer, media }
}

/** Resolve the `{ layer, media }` slice for a single-slice clip MCP tool from a
 *  top-level `layer_id` and merge it into the tool args. */
export function resolveClipSliceArgs(
  args: Record<string, unknown>,
  snapshot: Pick<Project, 'compositions' | 'media_pool'>,
): Record<string, unknown> {
  return { ...args, ...resolveTargetSlice(args, snapshot) }
}

/** `analyze_clips`: each item of `clips` gets the slice its own `layer_id` or
 *  `media_id` names, as a single-clip tool's top level does. */
export function resolveClipsArgs(
  args: Record<string, unknown>,
  snapshot: Pick<Project, 'compositions' | 'media_pool'>,
): Record<string, unknown> & { clips: Record<string, unknown>[] } {
  const clips = Array.isArray(args.clips) ? (args.clips as Record<string, unknown>[]) : []
  return { ...args, clips: clips.map((c) => ({ ...c, ...resolveTargetSlice(c, snapshot) })) }
}

/** The slice for a tool addressed by `layer_id` or by `media_id` (the source
 *  analyses: a pooled item needs no placed layer, M7). A layer wins — Rust
 *  checks that it plays the named media; a media id alone injects the pool
 *  item and no layer. */
function resolveTargetSlice(
  args: Record<string, unknown>,
  snapshot: Pick<Project, 'compositions' | 'media_pool'>,
): { layer: Layer | null; media: MediaItem | null } {
  const { layer_id: layerId, media_id: mediaId } = args as { layer_id?: unknown; media_id?: unknown }
  if (typeof layerId !== 'string' && typeof mediaId === 'string') return { layer: null, media: snapshot.media_pool[mediaId] ?? null }
  return resolveLayerSlice(typeof layerId === 'string' ? layerId : '', snapshot)
}

/** Resolve `detect_pauses`' slice: the SUBJECT Audio layer, its media, and the
 *  peaks file the detection must read.
 *
 *  Not `resolveClipSliceArgs`, because the named layer is not necessarily the
 *  one that plays — a VideoClip delegates to its linked audio (spec Decision 1)
 *  — and the detector's answer has to describe the samples the mixer will send.
 *  `peaks_path` follows the same principle one level down (Decision 11): when
 *  the subject's effect chain has a baked peaks sibling on disk, the bands the
 *  detection produces are read off the very file the timeline waveform draws,
 *  so the two can never disagree. `null` falls back to the media's own peaks
 *  rather than refusing, mirroring the tile fetch; export keeps its own strict
 *  gate.
 *
 *  A missing layer injects `layer: null` and lets Rust own the not-found
 *  refusal, exactly as the general resolver does. A layer with no subject is
 *  refused HERE instead: Rust accepts `Audio` only, so passing the VideoClip
 *  through would surface the host's own unresolved delegation as a wire-shape
 *  complaint about a layer kind the agent was invited to pass. */
export function resolvePauseComputeArgs(
  args: Record<string, unknown>,
  snapshot: Pick<Project, 'compositions' | 'media_pool'>,
  peaksPathFor: (subjectLayerId: string) => string | null,
): Record<string, unknown> {
  const layerId = (args as { layer_id?: string }).layer_id ?? ''
  const resolved = resolvePauseSubject(layerId, snapshot)
  if (!resolved.ok) {
    if (resolved.reason === 'plays_no_sound') throw playsNoSoundError('detect_pauses', layerId, snapshot)
    return { ...args, layer: null, media: null, peaks_path: null }
  }
  const { subject } = resolved
  const mediaId = subject.params.kind === 'Audio' ? subject.params.media : null
  return {
    ...args,
    layer: subject,
    media: mediaId ? snapshot.media_pool[mediaId] ?? null : null,
    peaks_path: peaksPathFor(subject.id),
    // Read by Rust only when the peaks file is missing: start the waveform job
    // then, unless one is running or has failed. A failed one stays failed for
    // the refusal to report; restarting it per retry would loop on a bad source.
    start_waveform_job: mediaId !== null && missingDerivativeState(mediaId, 'waveform') === 'pending',
  }
}

/** Resolve BOTH nested clip slices for a two-slice tool: each of `a` / `b` gets
 *  its `{ layer, media }` injected from its own `layer_id`, same
 *  single-source-of-truth contract as `resolveClipSliceArgs` (missing → null,
 *  Rust produces the not-found / not-video error per side). */
export function resolveTwoSliceArgs(
  args: Record<string, unknown>,
  snapshot: Pick<Project, 'compositions' | 'media_pool'>,
): Record<string, unknown> {
  const resolveSide = (raw: unknown): Record<string, unknown> => {
    const side = (raw ?? {}) as Record<string, unknown>
    return { ...side, ...resolveTargetSlice(side, snapshot) }
  }
  return {
    ...args,
    a: resolveSide((args as { a?: unknown }).a),
    b: resolveSide((args as { b?: unknown }).b),
  }
}
