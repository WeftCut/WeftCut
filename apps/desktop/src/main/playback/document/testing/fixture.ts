import { resolve } from 'node:path'
import { statSync } from 'node:fs'
import { mkProject, root, withGroup } from '../../../state/__tests__/fixtures/project'
import { seededGen } from '../../../state/ids'
import type { MediaItem, Project } from '../../../state/model'
import { applyAddLayer, applyAddTrack } from '../../../state/mutations/add'
import { audioParams, imageOverlayParams, mediaItemTemplate, videoClipParams } from '../../../state/mutations/media'
import { applyAddTransition } from '../../../state/mutations/transitions'
import { validate } from '../../../state/validate'
import type { Body } from '../../wire'
import type { Spec } from '../../worker'
import type { Projection } from '../project'

export function timeline() {
  const id = seededGen()
  const size = { width: 320, height: 240 }
  const base = mkProject({ idGen: id, root: size })
  const second = 1_000_000
  function add(kind: MediaItem['kind'], file: string) {
    const item = mediaItemTemplate(id(), kind, kind === 'Image' ? null : 2 * second)
    item.path_abs = resolve('fixtures/media', file)
    const stat = statSync(item.path_abs)
    item.file_size = stat.size
    item.file_mtime = Math.floor(stat.mtimeMs / 1000)
    item.metadata.video = kind === 'Image' ? { ...size, nb_frames: 1 } : { ...size, pix_fmt: 'yuv420p', codec: 'h264' }
    base.media_pool[item.id] = item
    return item.id
  }
  const first = add('Video', 'tiny.mp4')
  const other = add('Video', 'tiny.mkv')
  const still = add('Image', 'tiny.jpg')
  const hidden = add('Video', 'tiny.mp4')
  const sound = mediaItemTemplate(id(), 'Audio', second, true)
  sound.path_abs = '/home/u/track.wav'
  base.media_pool[sound.id] = sound
  const [a, b] = root(base).tracks
  const from = applyAddLayer(base, id, a.id, videoClipParams(first, 0, second, size), 0, second)
  const to = applyAddLayer(base, id, a.id, imageOverlayParams(still, size), second, 2 * second)
  applyAddTransition(base, id, from, to, second / 5, { kind: 'Crossfade' })
  applyAddLayer(base, id, b.id, videoClipParams(hidden, 0, second), 0, second)
  b.enabled = false
  const audio = applyAddTrack(base, id, null)
  applyAddLayer(base, id, audio, audioParams(sound.id, 0, second), 0, second)
  const { p, groupId } = withGroup(base, id, (group, view) => {
    applyAddLayer(view, id, group.tracks[0].id, videoClipParams(other, 0, second, size), 0, second)
  })
  validate(p)
  return { p, first, other, still, hidden, groupId, audio }
}

export function stagedVideos({ project }: Pick<Spec, 'project'>) {
  const pool = project.media_pool as Record<string, { decode_path: Body<'Planned'>['clips'][number]['decodePath'] }>
  const compositions = project.compositions as unknown as Projection['compositions']
  return Object.values(compositions).flatMap(c => c.tracks.flatMap(t => t.layers.flatMap(({ id, params }) =>
    params.kind === 'VideoClip' ? [{ layerId: id, mediaId: params.media, decodePath: pool[params.media].decode_path }] : [])))
}

export class Script {
  constructor(public project: Project) {}
  snapshot() { return this.project }
  listeners = new Set<(e: { new_snapshot: Project, replaced?: true }) => void>()
  subscribe(cb: (e: { new_snapshot: Project, replaced?: true }) => void) {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }
  edit(change: (p: Project) => void, replaced?: true) {
    this.project = structuredClone(this.project)
    change(this.project)
    for (const cb of this.listeners) cb({ new_snapshot: this.project, replaced })
  }
}

export function random(seed: number) {
  return (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed * limit / 0x100000000)
  }
}
