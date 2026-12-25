import type { MotifInput } from '../../../shared/nativeViewer'
import { motifEntry } from '../../../shared/motifs/projectMotifs'
import { layerParamsView, type MotifView } from '../../state/summary'
import { previewSource, proxyPreference } from '../../../shared/decode-route'
import type { Composition, LayerParams, MediaItem, MediaMetadata, Project, ProjectSettings } from '../../state/model'
import { isAnimatedImage, mediaExtent } from '../../state/mutations/media'
import type { FileFacts } from './contract'

export function version(file: Pick<FileFacts, 'file_size' | 'file_mtime'>) {
  return file.file_size + ':' + file.file_mtime
}

export function metadata({ duration_us, video }: MediaMetadata, still = false) {
  if (!video) return { duration_us, ...(video === null && { video }) }
  const fields = ['width', 'height', 'nb_frames']
  if (!still) fields.push('codec', 'pix_fmt', 'color_transfer', 'color_matrix', 'color_primaries', 'color_range')
  return { duration_us, video: Object.fromEntries(fields.filter(k => k in video).map(k => [k, video[k]])) }
}

function source(item: MediaItem, settings: ProjectSettings) {
  const { id, kind, path_abs } = item
  if (kind === 'Video') {
    const prefer = proxyPreference(id, settings.proxy_overrides, settings.prefer_proxies)
    const { proxy, useProxySource } = previewSource(item, prefer)
    if (useProxySource) return { kind, path: proxy, proxy: true as const, extent: mediaExtent(item) }
  }
  const still = kind === 'Image'
  return {
    kind, path: path_abs, proxy: false as const,
    facts: {
      version: version(item), metadata: metadata(item.metadata, still),
      ...(still && { animated: isAnimatedImage(item.metadata) }),
    },
  }
}

function visualParams({ graphic_role: _role, preserve_pitch: _pitch, ...visual }:
  LayerParams & { graphic_role?: string | null, preserve_pitch?: boolean }) {
  return visual
}

function picture(c: Composition, pending: Set<string>, media: Set<string>, p: Project, motifs: MotifInput[]) {
  const visible = new Set<string>()
  const tracks = []
  for (const track of c.tracks) {
    if (!track.enabled) continue
    const layers = []
    for (const { id, enabled, t_start_us, t_end_us, params, effects } of track.layers) {
      if (!enabled || params.kind === 'Audio') continue
      visible.add(id)
      if (params.kind === 'CompositionRef') pending.add(params.composition)
      if (params.kind === 'VideoClip' || params.kind === 'ImageOverlay') media.add(params.media)
      if (params.kind === 'Motif') {
        const { motif_id, props, src_in_us, media_keys, time_map, content_window, source_phase } =
          layerParamsView(params, p.media_pool) as MotifView
        motifs.push({ layerId: id, listed: !!motifEntry(p.motifs, motif_id), durationUs: t_end_us - t_start_us,
          grid: p.compositions[p.root_id].fps, view: { motif_id, props, src_in_us, media_keys, time_map, content_window, source_phase } })
      }
      layers.push({ id, enabled, t_start_us, t_end_us, params: visualParams(params), effects })
    }
    if (layers.length) tracks.push({ enabled: track.enabled, layers })
  }
  const transitions = c.transitions.filter(t => visible.has(t.from_layer) && visible.has(t.to_layer))
  const { id, width, height, fps, duration_us, color_space } = c
  return { id, width, height, fps, duration_us, color_space, tracks, transitions }
}

/** Only synchronous inputs to preparation participate in project change detection. */
export function projectPicture(p: Project, renderDivisor: number) {
  const pending = new Set([p.root_id])
  const media = new Set<string>()
  const motifs: MotifInput[] = []
  const compositions: Record<string, ReturnType<typeof picture>> = {}
  for (const id of pending) {
    const c = p.compositions[id]
    if (c) compositions[id] = picture(c, pending, media, p, motifs)
  }
  const sources: Record<string, ReturnType<typeof source>> = {}
  for (const id of media) {
    const item = p.media_pool[id]
    if (item) sources[id] = source(item, p.settings)
  }
  return { motifs, renderDivisor, schema_version: p.schema_version, root_id: p.root_id, compositions, sources }
}

export type Projection = ReturnType<typeof projectPicture>
