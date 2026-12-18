import { isDeepStrictEqual } from 'node:util'
import { isAnimatedImage } from '../state/mutations/media'
import type { Project, MediaItem, MediaVideoMetadata } from '../state/model'

export type ProbeVideo = (path: string) => Promise<MediaVideoMetadata | null>

function selectedProxy(project: Project, item: MediaItem) {
  const { proxy_overrides, prefer_proxies } = project.settings
  const prefer = proxy_overrides[item.id] ?? prefer_proxies
  return prefer && item.decode_route.route !== 'bypass' ? item.decode_route.quick_proxy : null
}

function videoInputs(project: Project) {
  const compositions: Record<string, unknown> = Object.create(null)
  const media = new Set<string>()
  const pending = [project.root_id]
  while (pending.length) {
    const key = pending.pop()!
    if (Object.hasOwn(compositions, key)) continue
    const comp = project.compositions[key]
    if (!comp || comp.color_space !== 'Bt709') return null
    const { width, height, fps, duration_us, color_space, tracks, transitions } = comp
    const visible = []
    const ids = new Set<string>()
    for (const track of tracks) {
      if (!track.enabled) continue
      const layers = []
      for (const { id, enabled, params, t_start_us, t_end_us, effects } of track.layers) {
        if (!enabled || params.kind === 'Audio') continue
        if (effects.length) return null
        switch (params.kind) {
          case 'VideoClip':
          case 'ImageOverlay': media.add(params.media); break
          case 'CompositionRef': pending.push(params.composition); break
          case 'Color': break
          default: return null
        }
        ids.add(id)
        layers.push({ id, enabled, params, t_start_us, t_end_us, effects })
      }
      if (layers.length) visible.push({ enabled: true, layers })
    }
    if (key === project.root_id && !visible.length) return null
    compositions[key] = { width, height, fps, duration_us, color_space, tracks: visible,
      transitions: transitions.filter(t => ids.has(t.from_layer) && ids.has(t.to_layer)) }
  }
  return { compositions, media }
}

/** Only reachable visual layers and selected media can change a picture. */
export function sameVideo(previous: Project, next: Project) {
  if (previous.project_id !== next.project_id || previous.root_id !== next.root_id) return false
  if (previous.compositions === next.compositions && previous.media_pool === next.media_pool
    && previous.settings === next.settings) return true
  const inputs = videoInputs(previous)
  if (previous.compositions !== next.compositions && !isDeepStrictEqual(inputs, videoInputs(next))) return false
  if (!inputs || (previous.media_pool === next.media_pool && previous.settings === next.settings)) return true
  for (const key of inputs.media) {
    const a = previous.media_pool[key]
    const b = next.media_pool[key]
    if (!a || !b || a.kind !== b.kind || !isDeepStrictEqual(a.metadata.video, b.metadata.video)
      || a.path_abs !== b.path_abs || a.file_mtime !== b.file_mtime || a.file_size !== b.file_size
      || (a.kind === 'Image' ? isAnimatedImage(a.metadata) !== isAnimatedImage(b.metadata)
        : selectedProxy(previous, a) !== selectedProxy(next, b))) return false
  }
  return true
}

/** Project only picture inputs. Paths come from the actor's live media pool,
 * including originals whose workspace copy has not finished yet. */
export async function videoSnapshot(project: Project, probe: ProbeVideo, signal: AbortSignal) {
  const { root_id, schema_version } = project
  const projected = videoInputs(project)
  if (!projected) return null
  const { media, compositions } = projected
  const paths: Record<string, string> = Object.create(null)
  const pool: Record<string, unknown> = Object.create(null)
  for (const id of media) {
    signal.throwIfAborted()
    const item = project.media_pool[id]
    const original = item?.metadata.video
    if (!original) return null
    if (item.kind === 'Image') {
      if (isAnimatedImage(item.metadata) || !/\.(png|jpe?g)$/i.test(item.path_abs)) return null
      paths[id] = item.path_abs
      pool[id] = { metadata: { video: original } }
      continue
    }
    if (item.kind !== 'Video') return null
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
  return { project: { schema_version, root_id, compositions, media_pool: pool }, paths }
}

export type VideoSnapshot = NonNullable<Awaited<ReturnType<typeof videoSnapshot>>>
