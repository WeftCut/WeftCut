import type { Project, MediaVideoMetadata } from '../state/model'

export type ProbeVideo = (path: string) => Promise<MediaVideoMetadata | null>

/** Project only picture inputs. Paths come from the actor's live media pool,
 * including originals whose workspace copy has not finished yet. */
export async function videoSnapshot(project: Project, probe: ProbeVideo, signal: AbortSignal) {
  const { root_id, schema_version, settings } = project
  const { width, height, fps, duration_us, color_space, tracks, transitions } = project.compositions[root_id]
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
  const paths: Record<string, string> = Object.create(null)
  const pool: Record<string, unknown> = Object.create(null)
  for (const id of media) {
    signal.throwIfAborted()
    const item = project.media_pool[id]
    const original = item?.metadata.video
    if (!original || item.kind !== 'Video') return null
    const prefer = settings.proxy_overrides[id] ?? settings.prefer_proxies
    const proxy = prefer && item.decode_route.route !== 'bypass' ? item.decode_route.quick_proxy : null
    const video = proxy ? await probe(proxy) : original
    signal.throwIfAborted()
    if (!video) return null
    paths[id] = proxy ?? item.path_abs
    pool[id] = {
      metadata: { video },
      preview_extent: { width: original.width, height: original.height },
    }
  }
  const root = { width, height, fps, duration_us, color_space, tracks: visible, transitions }
  return { project: { schema_version, root_id, compositions: { [root_id]: root }, media_pool: pool }, paths }
}

export type VideoSnapshot = NonNullable<Awaited<ReturnType<typeof videoSnapshot>>>
