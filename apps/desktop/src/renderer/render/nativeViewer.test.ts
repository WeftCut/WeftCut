import { afterEach, expect, it, vi } from 'vitest'
import type { Application } from 'pixi.js'
import type { ViewerSample } from '../../shared/nativeViewer'
import type { PreviewAudioEngine } from './audio/PreviewAudioEngine'
import type { Compositor } from './Compositor'
import { createNativeStage } from './nativeViewer'

vi.mock('pixi.js', () => ({
  Sprite: class {
    constructor(public texture: unknown) {}
    destroy() {}
  },
  Texture: { from: () => ({ destroy() {} }) },
}))

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

function stage(initialPlaying = true) {
  class Bitmap { close = vi.fn() }
  vi.stubGlobal('ImageBitmap', Bitmap)
  const open = vi.fn(() => 'slot')
  const close = vi.fn()
  const observe = vi.fn<(_key: string, sample: ViewerSample) => void>()
  let receive!: (event: unknown) => void
  const win = {
    nativeVideoViewer: { open, close, observe },
    addEventListener: (_: string, listener: typeof receive) => { receive = listener },
    removeEventListener: vi.fn(),
  }
  vi.stubGlobal('window', win)
  const project = { project_id: 'project', root_id: 'root', endUs: 5_000_000, fps_num: 30, fps_den: 1 }
  const playback = { playing: initialPlaying, now: 0 }
  const app = { stage: { addChild: (sprite: unknown) => sprite } } as unknown as Application
  const setSuspended = vi.fn()
  const compositor = { stage: { renderable: true }, setSuspended } as unknown as Compositor
  vi.spyOn(performance, 'now').mockImplementation(() => playback.now)
  const audio = { isPlaying: () => playback.playing, presentationUs: () => 0 } as unknown as PreviewAudioEngine
  const viewer = createNativeStage(app, compositor, audio, () => project)!
  const send = (data: object) => receive({ source: win, data: { viewerKey: 'slot', ...data } })
  const picture = (positionUs: number, epoch = observe.mock.lastCall![1].epoch) => {
    const bitmap = new Bitmap()
    send({ positionUs, epoch, bitmap })
    return bitmap
  }
  viewer.tick(0)
  send({ ready: true })
  return { viewer, open, close, observe, send, picture, compositor, setSuspended, playback }
}

it('asks for two frame durations of lead while playing', () => {
  const { observe, viewer } = stage()
  viewer.tick(0)
  expect(observe.mock.lastCall![1].leadUs).toBe(Math.round(2_000_000 / 30))
})

it('keeps the paused picture through play start until the new epoch picture is presented', () => {
  const { viewer, picture, observe, playback } = stage(false)
  viewer.tick(0)
  const paused = picture(0)
  viewer.tick(0)
  expect(viewer.positionUs()).toBe(0)
  playback.playing = true
  viewer.seek(true)
  viewer.tick(0)
  expect(viewer.positionUs()).toBe(0)
  const playing = picture(0)
  viewer.tick(0)
  expect(viewer.positionUs()).toBe(0)
  expect(paused.close).toHaveBeenCalledOnce()
  expect(playing.close).not.toHaveBeenCalled()
  expect(observe.mock.lastCall![1].leadUs).toBe(Math.round(2_000_000 / 30))
  viewer.dispose()
})

it('uses the paused miss limit for an epoch first picture and the playing limit afterwards', () => {
  const { viewer, picture, playback } = stage()
  viewer.tick(0)
  playback.now = 500
  viewer.tick(0)
  expect(viewer.positionUs()).toBeNull()
  const first = picture(0)
  viewer.tick(0)
  expect(viewer.positionUs()).toBe(0)
  playback.now = 501
  viewer.tick(33_333)
  playback.now = 751
  viewer.tick(33_333)
  expect(viewer.positionUs()).toBe(0)
  playback.now = 752
  viewer.tick(33_333)
  expect(viewer.positionUs()).toBeNull()
  expect(first.close).toHaveBeenCalledOnce()
  viewer.dispose()
})

it('waits for the audio target and rejects an old read after a same-time seek without reopening', () => {
  const { viewer, picture, observe, setSuspended, open } = stage()
  viewer.tick(0)
  const previous = observe.mock.lastCall![1].epoch
  const late = picture(0)
  const next = picture(66_667)
  viewer.tick(33_333)
  expect(late.close).toHaveBeenCalledOnce()
  expect(setSuspended).not.toHaveBeenCalled()
  viewer.tick(66_667)
  expect(setSuspended).toHaveBeenLastCalledWith(true)
  viewer.seek()
  expect(viewer.positionUs()).toBeNull()
  expect(setSuspended).toHaveBeenLastCalledWith(true)
  viewer.tick(66_667)
  const stale = picture(66_667, previous)
  viewer.tick(66_667)
  expect(stale.close).toHaveBeenCalledOnce()
  expect(viewer.positionUs()).toBeNull()
  const fresh = picture(66_667)
  viewer.tick(66_667)
  expect(next.close).toHaveBeenCalledOnce()
  expect(viewer.positionUs()).toBe(66_667)
  expect(open).toHaveBeenCalledOnce()
  viewer.dispose()
  expect(fresh.close).toHaveBeenCalledOnce()
})

it('restores Pixi on worker failure and avoids a launch loop', () => {
  const { viewer, open, picture, compositor, send, close } = stage()
  viewer.tick(0)
  const first = picture(0)
  viewer.tick(0)
  expect(compositor.stage.renderable).toBe(false)
  send({ end: true })
  viewer.seek()
  viewer.tick(33_333)
  expect(compositor.stage.renderable).toBe(true)
  expect(first.close).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
  expect(open).toHaveBeenCalledOnce()
  viewer.projectChanged()
  viewer.tick(33_333)
  expect(open).toHaveBeenCalledTimes(2)
  viewer.dispose()
})

it('keeps ready paths across an ordinary end and exposes a refusal reason from end', () => {
  const ordinary = stage()
  const paths = { bars: { lane: 'vaapi', device: '/dev/dri/renderD128' } } as const
  ordinary.send({ ready: true, decodePaths: paths })
  ordinary.send({ end: true })
  expect(ordinary.viewer.decodePaths()).toEqual(paths)
  expect(ordinary.viewer.unsupportedReason()).toBeNull()
  ordinary.viewer.dispose()

  const refused = stage()
  refused.send({ ready: true, decodePaths: paths })
  refused.send({ end: true, reason: 'planes transport does not carry d3d11va' })
  expect(refused.viewer.decodePaths()).toEqual(paths)
  expect(refused.viewer.unsupportedReason()).toBe('planes transport does not carry d3d11va')
  refused.viewer.projectChanged()
  refused.viewer.tick(0)
  refused.send({ ready: true, decodePaths: paths })
  expect(refused.viewer.unsupportedReason()).toBeNull()
  refused.viewer.dispose()
})
