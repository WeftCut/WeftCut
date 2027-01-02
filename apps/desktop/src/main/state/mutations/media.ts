import type { AudioParams, LayerParams, MediaItem, MediaMetadata, Project, Track, Uuid } from '../model'
import type { DecodeRoute } from '../../../shared/decode-route'
import type { ProjectPath } from '../../../shared/projectPath'
import type { IdGen } from '../ids'
import { CommandFailure } from '../errors'
import { defaultTransform } from './add'
import { pruneEmptiedTrack, requireLayer } from './helpers'
import { eachLayer } from '../model'
import { mediaAtFolder } from '../projectFile'
import type { PathPlatform } from '../projectPathNative'
import { MIN_IMAGE_DURATION_US } from '../../../shared/tuning'

/** The canonical VideoClip layer shape. blend_mode
 *  default = Normal, transform default per defaultTransform. */
export function videoClipParams(media: Uuid, srcInUs: number, srcOutUs: number, size?: { width: number; height: number }): LayerParams {
  return { kind: 'VideoClip', media, src_in_us: srcInUs, src_out_us: srcOutUs,
    transform: defaultTransform((size?.width ?? 0) / 2, (size?.height ?? 0) / 2), opacity: { mode: 'Static', value: 1 }, crop: null,
    flip_h: false, flip_v: false, blend_mode: 'Normal', fade_in_us: 0, fade_out_us: 0 }
}
/** Standalone Audio layer. AudioRole is
 *  #[serde(rename_all="kebab-case")] (audio_role.rs:14), so Rust AudioRole::Music
 *  serializes to the lowercase wire form "music" — the TS model's AudioRole. */
export function audioParams(media: Uuid, srcInUs: number, srcOutUs: number): AudioParams {
  return { kind: 'Audio', media, src_in_us: srcInUs, src_out_us: srcOutUs,
    gain_db: { mode: 'Static', value: 0 }, pan: { mode: 'Static', value: 0 },
    fade_in_us: 0, fade_out_us: 0, mute: false, role: 'music' }
}
/** Whether an image's probe found it animated: more than one frame, a
 *  duration a placement keeps (`MIN_IMAGE_DURATION_US`), or the APNG
 *  container, whose probe reports neither. LANDMINE: ffprobe reads an
 *  animated WebP as it reads a still one (`webp_pipe`, no frame count, no
 *  duration), so it reads as still here though the renderer, which counts
 *  decoded frames, loops it. */
export function isAnimatedImage(metadata: MediaMetadata): boolean {
  return (metadata.video?.nb_frames ?? 0) > 1 || (metadata.duration_us ?? 0) >= MIN_IMAGE_DURATION_US
    || (metadata.container_format ?? '').split(',').includes('apng')
}

/** Image overlay (no src range; validator checks
 *  only the media ref). Untagged unless the caller names a graphic role. */
export function imageOverlayParams(media: Uuid, size?: { width: number; height: number }, graphicRole: string | null = null): LayerParams {
  return { kind: 'ImageOverlay', media, transform: defaultTransform((size?.width ?? 0) / 2, (size?.height ?? 0) / 2),
    opacity: { mode: 'Static', value: 1 }, blend_mode: 'Normal', fade_in_us: 0, fade_out_us: 0, graphic_role: graphicRole }
}

/** Fixed-defaults media-pool item. imported_at is reconciled against the
 *  regenerated oracle (the only Rust-DateTime-fragile field). path_abs uses
 *  forward slashes so Rust PathBuf serialization is platform-stable.
 *  withAudio fills state/media.rs AudioStreamMeta { sample_rate:0, channels:0, codec:"" }
 *  — the auto-pair predicate checks audio.is_some(), not the field values. */
export function mediaItemTemplate(id: Uuid, kind: MediaItem['kind'], durationUs: number | null, withAudio = false): MediaItem {
  return {
    id, label: null, path_abs: 'media/clip.bin', path_rel: null, kind,
    metadata: { duration_us: durationUs, video: null,
      audio: withAudio ? { sample_rate: 0, channels: 0, codec: '' } : null,
      container_format: null },
    file_hash_blake3: '0', file_size: 0, file_mtime: 0, imported_at: '2026-01-01T00:00:00Z',
    decode_route: { route: 'bypass' }, conform_path: null, waveform_path: null, thumbnails_dir: null,
  }
}

/** state/command.rs MediaDerivativesPatch — the wire patch a completed Rust job
 *  emits (`media:derivatives`). The route signals fold into `decode_route`:
 *   - `set_route` authoritatively replaces the variant (import decision /
 *     route-correction).
 *   - `quick_proxy_landed` is the tri-state quick-proxy slot (Option<Option<P>>
 *     in Rust → `'quick_proxy_landed' in patch` here; null = cleared); folded
 *     into DirectExport/Proxied, ignored on Bypass.
 *   - `full_proxy_landed` is the same tri-state for the full export master;
 *     folded into Proxied/NativeSw only.
 *  waveform/conform/thumbnails are plain Option<T> (set-or-leave; never cleared). */
export interface MediaDerivativesPatch {
  set_route?: DecodeRoute
  quick_proxy_landed?: string | null
  full_proxy_landed?: string | null
  waveform_path?: string | null
  conform_path?: string | null
  thumbnails_dir?: string | null
}
export interface WorkspacePaths {
  path_abs: string; path_rel: ProjectPath | null; file_hash_blake3: string; file_size: number; file_mtime: number
}

/** set_media_derivatives — patch one pool item's derivative fields, returning
 *  a new pool. MediaNotFound if absent. No validation. The caller replaces the
 *  pool everywhere + broadcasts unrecorded. */
export function applySetMediaDerivatives(pool: Record<string, MediaItem>, id: Uuid, patch: MediaDerivativesPatch): Record<string, MediaItem> {
  const item = pool[id]
  if (!item) throw new CommandFailure({ error: 'MediaNotFound', media: id })
  const next: MediaItem = { ...item }
  // Fold the route signals into decode_route (the locality hub): set_route
  // replaces the variant outright; the landings fold into whatever variant is
  // current. `'key' in patch` mirrors the Rust Option<Option<…>> tri-state.
  let route: DecodeRoute = next.decode_route
  if ('set_route' in patch && patch.set_route) route = patch.set_route
  if ('quick_proxy_landed' in patch) {
    const q = patch.quick_proxy_landed ?? null
    if (route.route === 'direct-export' || route.route === 'proxied' || route.route === 'native-sw') route = { ...route, quick_proxy: q }
    // Bypass: no quick slot — ignore (Rust never emits this; defensive).
  }
  if ('full_proxy_landed' in patch) {
    const f = patch.full_proxy_landed ?? null
    if (route.route === 'proxied' || route.route === 'native-sw') route = { ...route, full_proxy: f }
  }
  next.decode_route = route
  // plain Option<PathBuf> (Rust `if let Some(p)`): set only when present-and-non-null.
  if (patch.waveform_path != null) next.waveform_path = patch.waveform_path
  if (patch.conform_path != null) next.conform_path = patch.conform_path
  if (patch.thumbnails_dir != null) next.thumbnails_dir = patch.thumbnails_dir
  return { ...pool, [id]: next }
}

/** set_media_workspace_paths — set the workspace-relative path + file
 *  fingerprint after the import copy, or after an import relinks an item whose
 *  file was gone (path_rel null until that file is copied into Media/). */
export function applySetMediaWorkspacePaths(pool: Record<string, MediaItem>, id: Uuid, paths: WorkspacePaths): Record<string, MediaItem> {
  const item = pool[id]
  if (!item) throw new CommandFailure({ error: 'MediaNotFound', media: id })
  return { ...pool, [id]: { ...item, path_abs: paths.path_abs, path_rel: paths.path_rel,
    file_hash_blake3: paths.file_hash_blake3, file_size: paths.file_size, file_mtime: paths.file_mtime } }
}

/** rebase_media — the pool of the project now in `projectDir` (Save As):
 *  each item inside the folder at its path there, an external one where it
 *  was, and the derivatives `derivatives` holds for it as the only ready
 *  ones: a derivative of the old folder's cache is not this folder's. */
export function applyRebaseMedia(pool: Record<string, MediaItem>, projectDir: string, derivatives: Record<string, MediaDerivativesPatch>, platform: PathPlatform = process.platform): Record<string, MediaItem> {
  return foldDerivatives(mediaAtFolder(pool, projectDir, platform), derivatives)
}

/** `pool` with each patch of `derivatives` folded in as `set_media_derivatives`
 *  would; an entry for an id the pool does not hold is ignored. */
export function foldDerivatives(pool: Record<string, MediaItem>, derivatives: Record<string, MediaDerivativesPatch>): Record<string, MediaItem> {
  const next = { ...pool }
  for (const [id, patch] of Object.entries(derivatives)) {
    if (Object.hasOwn(next, id)) next[id] = applySetMediaDerivatives({ [id]: next[id]! }, id, patch)[id]!
  }
  return next
}

/** Set ONLY the source content hash on a pool item — used by the hash-first
 *  import: the standalone BLAKE3 pass result replaces the provisional probe
 *  hash BEFORE any derivative job is enqueued. UNRECORDED, no validation
 *  (like the sibling setters). MediaNotFound if absent. */
export function applySetMediaHash(pool: Record<string, MediaItem>, id: Uuid, hash: string): Record<string, MediaItem> {
  const item = pool[id]
  if (!item) throw new CommandFailure({ error: 'MediaNotFound', media: id })
  return { ...pool, [id]: { ...item, file_hash_blake3: hash } }
}

/** Whether `item` is a video whose probe predates levels: the key is absent,
 *  where a probe that found no level leaves null. */
export function lacksLevel(item: MediaItem): boolean {
  return item.kind === 'Video' && item.metadata.video != null && !Object.hasOwn(item.metadata.video, 'level')
}

/** fill_media_levels — record each level on its item where the item
 *  `lacksLevel`; a recorded level is never replaced, and an id the pool does
 *  not hold is ignored. Answers `pool` itself when nothing was filled. */
export function applyFillMediaLevels(pool: Record<string, MediaItem>, levels: Record<string, number | null>): Record<string, MediaItem> {
  let next = pool
  for (const [id, level] of Object.entries(levels)) {
    const item = pool[id]
    if (!item || !lacksLevel(item)) continue
    if (next === pool) next = { ...pool }
    next[id] = { ...item, metadata: { ...item.metadata, video: { ...item.metadata.video, level } } }
  }
  return next
}

/** Layer ids referencing this media, in composition-then-track-then-layer
 *  order, across EVERY composition — a Group's clip pins its media too.
 *  VideoClip/Audio/ImageOverlay only. */
export function referencingLayers(p: Project, id: Uuid): Uuid[] {
  const out: Uuid[] = []
  for (const { layer: l } of eachLayer(p)) {
    const k = l.params.kind
    if ((k === 'VideoClip' || k === 'Audio' || k === 'ImageOverlay') && l.params.media === id) out.push(l.id)
  }
  return out
}

/** separate_audio — lift an Audio layer onto a fresh non-reserved track
 *  inserted directly BEFORE its source. The new-track id is minted AFTER the
 *  locate + kind checks (so LayerNotFound/WrongLayerKind burn no id) but
 *  BEFORE commit's op_id (the keystone). Track defaults == applyAddTrack.
 *  No autofit (no time change). */
export function applySeparateAudio(p: Project, idGen: IdGen, layerId: Uuid): Uuid {
  const { comp: c, track: source, layer, trackIndex: ti, layerIndex: li } = requireLayer(p, layerId)
  if (layer.params.kind !== 'Audio') throw new CommandFailure({ error: 'WrongLayerKind', layer: layerId, expected: 'Audio' })

  const newId = idGen() // after the checks, before commit's op_id (keystone)
  // THE ONE TRACK THAT KEEPS A STORED LABEL. Every other track leaves `label`
  // null and lets the renderer derive the name (docs/data-model.md#track) —
  // this one records WHICH source the audio was lifted from, and the display
  // layer cannot recompute that once the layer has moved on. Do not copy this
  // pattern.
  //
  // The exception is only earned when the source HAS a name to record. A source
  // on its own derived name gives nothing to quote, and quoting main's idea of
  // that name would write an untranslatable literal into the project file — so
  // the lane falls back to a derived name of its own. Blank counts as absent.
  const srcLabel = source.label?.trim()
  const label = srcLabel ? `${srcLabel} (audio)` : null
  const sourceTrackId = source.id // read before the splices; the prune names a lane, not an index
  source.layers.splice(li, 1)
  const newTrack: Track = { id: newId, label, enabled: true, locked: false, muted: false, solo: false,
    removable: true, role: null, transient: true, height_px: 64, layers: [layer] }
  c.tracks.splice(ti, 0, newTrack)
  // Lifting is a layer leaving a lane, so the one cleanup rule applies here too —
  // reachable only when the audio was that lane's last layer, which the usual
  // A/V-pair case never is. The lifted lane was inserted at the source's own
  // index, so it ends up occupying the slot the pruned lane vacated.
  pruneEmptiedTrack(c, sourceTrackId)
  return newId
}

/** Probed source pixels, never proxy dimensions. */
export function mediaExtent(item: MediaItem | undefined): { width: number; height: number } | undefined {
  const video = item?.metadata.video as { width?: number; height?: number } | null | undefined
  return video?.width && video.height ? { width: video.width, height: video.height } : undefined
}
