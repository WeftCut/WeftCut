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

afterEach(() => vi.unstubAllGlobals())

function stage() {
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
  const app = { stage: { addChild: (sprite: unknown) => sprite } } as unknown as Application
  const setSuspended = vi.fn()
  const compositor = { stage: { renderable: true }, setSuspended } as unknown as Compositor
  const audio = { isPlaying: () => true, presentationUs: () => 0 } as unknown as PreviewAudioEngine
  const viewer = createNativeStage(app, compositor, audio, () => project)!
  const send = (data: object) => receive({ source: win, data: { viewerKey: 'slot', ...data } })
  const picture = (positionUs: number, epoch = observe.mock.lastCall![1].epoch) => {
    const bitmap = new Bitmap()
    send({ positionUs, epoch, bitmap })
    return bitmap
  }
  viewer.tick(0, 16)
  send({ ready: true })
  return { viewer, open, close, observe, send, picture, compositor, setSuspended }
}

it('waits for the audio target and rejects an old read after a same-time seek without reopening', () => {
  const { viewer, picture, observe, setSuspended, open } = stage()
  viewer.tick(0, 16)
  const previous = observe.mock.lastCall![1].epoch
  const late = picture(0)
  const next = picture(66_667)
  viewer.tick(33_333, 16)
  expect(late.close).toHaveBeenCalledOnce()
  expect(setSuspended).not.toHaveBeenCalled()
  viewer.tick(66_667, 16)
  expect(setSuspended).toHaveBeenLastCalledWith(true)
  viewer.seek()
  expect(viewer.positionUs()).toBeNull()
  expect(setSuspended).toHaveBeenLastCalledWith(true)
  viewer.tick(66_667, 16)
  const stale = picture(66_667, previous)
  viewer.tick(66_667, 16)
  expect(stale.close).toHaveBeenCalledOnce()
  expect(viewer.positionUs()).toBeNull()
  const fresh = picture(66_667)
  viewer.tick(66_667, 16)
  expect(next.close).toHaveBeenCalledOnce()
  expect(viewer.positionUs()).toBe(66_667)
  expect(open).toHaveBeenCalledOnce()
  viewer.dispose()
  expect(fresh.close).toHaveBeenCalledOnce()
})

it('restores Pixi on worker failure and avoids a launch loop', () => {
  const { viewer, open, picture, compositor, send, close } = stage()
  viewer.tick(0, 16)
  const first = picture(0)
  viewer.tick(0, 16)
  expect(compositor.stage.renderable).toBe(false)
  send({ end: true })
  viewer.seek()
  viewer.tick(33_333, 16)
  expect(compositor.stage.renderable).toBe(true)
  expect(first.close).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
  expect(open).toHaveBeenCalledOnce()
  viewer.projectChanged()
  viewer.tick(33_333, 16)
  expect(open).toHaveBeenCalledTimes(2)
  viewer.dispose()
})
