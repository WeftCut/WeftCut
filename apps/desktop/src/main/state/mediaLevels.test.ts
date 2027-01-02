import { expect, it, vi } from 'vitest'
import { createActor } from './actor'
import { blankProject, type MediaItem } from './model'
import { seededGen } from './ids'
import { mediaItemTemplate } from './mutations/media'
import { fillMediaLevels } from './mediaLevels'

/** What a probe of `path` answers: the item JSON `probeMedia` returns, of
 *  which the fill reads the video stream alone. */
const probed = (video: Record<string, unknown> | null): string =>
  JSON.stringify({ ...mediaItemTemplate('00000000-0000-0000-0000-00000000beef', 'Video', 1), metadata: { duration_us: 1, video } })

function setup() {
  const idGen = seededGen()
  const project = blankProject(idGen, 'levels')
  const video = (path: string, stream: Record<string, unknown> | null): MediaItem => ({
    ...mediaItemTemplate(idGen(), 'Video', 1_000_000), path_abs: path, file_hash_blake3: `hash-of-${path}`,
    metadata: { duration_us: 1_000_000, video: stream } })
  // Two videos from before levels were stored, one stored since with no
  // level to declare, and a still.
  const a = video('/workspace/Media/a.mp4', { codec: 'h264', width: 1920 })
  const b = video('/workspace/Media/b.mov', { codec: 'hevc', width: 3840 })
  const known = video('/workspace/Media/c.webm', { codec: 'vp9', level: null })
  const still: MediaItem = { ...video('/workspace/Media/d.png', { codec: 'png' }), kind: 'Image' }
  project.media_pool = { [a.id]: a, [b.id]: b, [known.id]: known, [still.id]: still }
  const actor = createActor({ initial: project, idGen })
  const probe = vi.fn(async (path: string) => probed({ codec: 'x', level: path.endsWith('a.mp4') ? 51 : 153 }))
  let generation = 0
  const deps = { actor, compute: { probeMedia: probe, hashMediaSource: vi.fn(), parseSubtitles: vi.fn(), synthesizeSpeechCompute: vi.fn() },
    workspaceDir: () => '/workspace', importGeneration: () => generation }
  const events: string[] = []
  actor.subscribe((e) => events.push(e.summary))
  const level = (item: MediaItem) => actor.snapshot().media_pool[item.id]?.metadata.video?.level
  return { deps, a, b, known, still, probe, events, level, holds: vi.fn(async (_: MediaItem) => true), invalidate: () => { generation++ } }
}

it('probes only the videos stored without a level and records them in one write', async () => {
  const { deps, a, b, known, still, probe, events, level, holds } = setup()
  const report = vi.fn()
  await fillMediaLevels(deps, report, holds)
  expect(probe.mock.calls.map(([path]) => path)).toEqual([a.path_abs, b.path_abs])
  expect([level(a), level(b), level(known)]).toEqual([51, 153, null])
  expect(Object.hasOwn(deps.actor.snapshot().media_pool[still.id].metadata.video!, 'level')).toBe(false)
  expect(events).toEqual(['Recorded media levels'])
  expect(report).not.toHaveBeenCalled()
})

it('finds nothing to probe on the next open', async () => {
  const { deps, probe, events, holds } = setup()
  await fillMediaLevels(deps, vi.fn(), holds)
  probe.mockClear()
  await fillMediaLevels(deps, vi.fn(), holds)
  expect(probe).not.toHaveBeenCalled()
  expect(events).toHaveLength(1)
})

it('records that a stream declares no level, so the file is not probed again', async () => {
  const { deps, a, probe, level, holds } = setup()
  probe.mockResolvedValue(probed({ codec: 'h264', level: null }))
  await fillMediaLevels(deps, vi.fn(), holds)
  expect(level(a)).toBeNull()
  expect(Object.hasOwn(deps.actor.snapshot().media_pool[a.id].metadata.video!, 'level')).toBe(true)
})

it('reads no level from a file that no longer holds the imported bytes', async () => {
  const { deps, a, b, probe, level, holds } = setup()
  holds.mockImplementation(async (item) => item.id !== a.id)
  await fillMediaLevels(deps, vi.fn(), holds)
  expect(probe.mock.calls.map(([path]) => path)).toEqual([b.path_abs])
  expect(level(a)).toBeUndefined()
  expect(level(b)).toBe(153)
})

it('leaves an item whose probe fails for the next open and goes on to the rest', async () => {
  const { deps, a, b, probe, level, holds } = setup()
  const error = new Error('moov atom not found')
  probe.mockImplementation(async (path) => { if (path === a.path_abs) throw error; return probed({ level: 153 }) })
  const report = vi.fn()
  await fillMediaLevels(deps, report, holds)
  expect(report).toHaveBeenCalledExactlyOnceWith(a.id, error)
  expect(level(a)).toBeUndefined()
  expect(level(b)).toBe(153)
})

it('writes nothing when the probe reads no streams, and stops asking', async () => {
  const { deps, a, b, probe, events, level, holds } = setup()
  probe.mockResolvedValue(probed(null))
  await fillMediaLevels(deps, vi.fn(), holds)
  expect(probe).toHaveBeenCalledTimes(1)
  expect([level(a), level(b)]).toEqual([undefined, undefined])
  expect(events).toEqual([])
})

it('drops a level read before the item came to hold other bytes', async () => {
  const { deps, a, b, probe, level, holds } = setup()
  probe.mockImplementation(async (path) => {
    if (path === b.path_abs) {
      deps.actor.dispatch('set_media_workspace_paths', { media: a.id, paths: { path_abs: a.path_abs, path_rel: 'Media/a.mp4', file_hash_blake3: 'other-bytes', file_size: 2, file_mtime: 2 } })
    }
    return probed({ level: 51 })
  })
  await fillMediaLevels(deps, vi.fn(), holds)
  expect(level(a)).toBeUndefined()
  expect(level(b)).toBe(51)
})

it('cannot record a level after the project is closed or reopened', async () => {
  const { deps, a, probe, level, holds, invalidate } = setup()
  let resolve!: (json: string) => void
  probe.mockImplementation(() => new Promise<string>(r => { resolve = r }))
  const fill = fillMediaLevels(deps, vi.fn(), holds)
  await vi.waitFor(() => expect(probe).toHaveBeenCalled())
  invalidate()
  resolve(probed({ level: 51 }))
  await expect(fill).rejects.toThrow(/cancelled/i)
  expect(level(a)).toBeUndefined()
})
