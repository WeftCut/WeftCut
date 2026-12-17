import { isDeepStrictEqual } from 'node:util'
import type { Project, MediaItem, MediaVideoMetadata } from '../state/model'

export type ProbeVideo = (path: string) => Promise<MediaVideoMetadata | null>

function selectedProxy(project: Project, item: MediaItem) {
  const { proxy_overrides, prefer_proxies } = project.settings
  const prefer = proxy_overrides[item.id] ?? prefer_proxies
  return prefer && item.decode_route.route !== 'bypass' ? item.decode_route.quick_proxy : null
}

function videoInputs(project: Project) {
  const { width, height, fps, duration_us, color_space, tracks, transitions } = project.compositions[project.root_id]
  if (transitions.length || color_space !== 'Bt709') return null
  const media = new Set<string>()
  const visible = []
  for (const track of tracks) {
    if (!track.enabled) continue
    const layers = []
    for (const { id, enabled, params, t_start_us, t_end_us, effects } of track.layers) {
      if (!enabled || params.kind === 'Audio') continue
      if (params.kind !== 'VideoClip' || effects.length) return null
      media.add(params.media)
      layers.push({ id, enabled, params, t_start_us, t_end_us, effects })
    }
    if (layers.length) visible.push({ enabled: true, layers })
  }
  if (!media.size) return null
  const root = { width, height, fps, duration_us, color_space, tracks: visible, transitions }
  return { root, media }
}

/** Thumbnail, waveform and unused proxy updates can replace a pool entry
 * during playback without changing any decoder's source. */
export function sameVideo(previous: Project, next: Project) {
  const root = previous.compositions[previous.root_id]
  if (previous.project_id !== next.project_id || previous.root_id !== next.root_id
    || (root !== next.compositions[next.root_id] && !isDeepStrictEqual(videoInputs(previous), videoInputs(next)))) return false
  if (previous.media_pool === next.media_pool && previous.settings === next.settings) return true
  for (const track of root.tracks) {
    if (!track.enabled) continue
    for (const { enabled, params } of track.layers) {
      if (!enabled || params.kind !== 'VideoClip') continue
      const a = previous.media_pool[params.media]
      const b = next.media_pool[params.media]
      if (!a || !b || a.kind !== b.kind || !isDeepStrictEqual(a.metadata.video, b.metadata.video)
        || a.path_abs !== b.path_abs || a.file_mtime !== b.file_mtime || a.file_size !== b.file_size
        || selectedProxy(previous, a) !== selectedProxy(next, b)) return false
    }
  }
  return true
}

/** Project only picture inputs. Paths come from the actor's live media pool,
 * including originals whose workspace copy has not finished yet. */
export async function videoSnapshot(project: Project, probe: ProbeVideo, signal: AbortSignal) {
  const { root_id, schema_version } = project
  const projected = videoInputs(project)
  if (!projected) return null
  const { media, root } = projected
  const paths: Record<string, string> = Object.create(null)
  const pool: Record<string, unknown> = Object.create(null)
  for (const id of media) {
    signal.throwIfAborted()
    const item = project.media_pool[id]
    const original = item?.metadata.video
    if (!original || item.kind !== 'Video') return null
    const proxy = selectedProxy(project, item)
    const video = proxy ? await probe(proxy) : original
    signal.throwIfAborted()
    if (!video) return null
    paths[id] = proxy ?? item.path_abs
    pool[id] = {
      version: JSON.stringify([item.file_size, item.file_mtime]),
      metadata: { video },
      preview_extent: { width: original.width, height: original.height },
    }
  }
  return { project: { schema_version, root_id, compositions: { [root_id]: root }, media_pool: pool }, paths }
}

export type VideoSnapshot = NonNullable<Awaited<ReturnType<typeof videoSnapshot>>>
