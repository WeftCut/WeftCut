/// <reference types="vite/client" />
import type { contextBridge, ipcRenderer, SharedTextureImported } from 'electron'
import {
  pictureNow, pictureRing, viewerIpc, type BitmapDelivery, type ClockBridge, type Control, type Observation,
  type PictureIdentity, type PreloadStage, type PictureCommand, type TextureTag, type ViewerMessage, type ViewerRelease,
} from '../shared/nativeViewer'
import type { SlotReader } from './slotReader'

type Texture = Pick<SharedTextureImported, 'getVideoFrame' | 'release'>
type Deliver = (picture: PictureIdentity, bitmap: ImageBitmap, stage?: PreloadStage) => void | Promise<void>

export function createReceiver(acknowledge: (id: ViewerRelease) => void, deliver: Deliver,
  stages?: ReturnType<typeof pictureRing<PreloadStage>>) {
  let through = 0n
  let closed = false
  const pending = new Set<() => void>()
  let tail = Promise.resolve()

  function receive(picture: PictureIdentity, source: Uint8Array | Texture) {
    let stage: PreloadStage | undefined
    if (stages) {
      stage = { picture, received: pictureNow() }
      stages.push(stage)
    }
    let frame: VideoFrame | undefined
    function release() {
      if (!pending.delete(release)) return
      try { frame?.close() } finally {
        try {
          if (source instanceof Uint8Array) acknowledge(picture.id)
          else source.release()
        } catch { /* renderer or GPU process gone */ }
      }
    }
    pending.add(release)
    // Shared imports can arrive out of order. They must never displace a
    // later delivery, even if that delivery has already been converted.
    if (closed || BigInt(picture.id) <= through) {
      release()
      return Promise.resolve()
    }
    through = BigInt(picture.id)
    tail = tail.then(async () => {
      if (closed) return
      let bitmap: ImageBitmap
      try {
        if (stage) stage.dequeued = pictureNow()
        const input = source instanceof Uint8Array
          ? new ImageData(new Uint8ClampedArray(source.buffer as ArrayBuffer, source.byteOffset, source.byteLength),
            picture.width, picture.height)
          : (frame = source.getVideoFrame())
        if (stage) stage.converting = pictureNow()
        bitmap = await createImageBitmap(input, { colorSpaceConversion: 'none', premultiplyAlpha: 'premultiply' })
        if (stage) stage.converted = pictureNow()
      } catch {
        return
      } finally { release() }
      if (closed) return bitmap.close()
      try {
        if (stage) await deliver(picture, bitmap, stage)
        else await deliver(picture, bitmap)
      } catch { bitmap.close() }
    })
    return tail
  }

  return {
    bytes(picture: PictureIdentity, bytes: Uint8Array) { return receive(picture, bytes) },
    texture(texture: Texture, picture: PictureIdentity) { return receive(picture, texture) },
    close() {
      closed = true
      for (const release of pending) release()
    },
  }
}

function latest<T>(send: (value: T) => Promise<unknown>) {
  let pending: T | undefined
  let busy = false
  return async (value: T) => {
    pending = value
    if (busy) return
    busy = true
    while (pending !== undefined) {
      const next: T = pending
      pending = undefined
      try { await send(next) } catch { /* document gone */ }
    }
    busy = false
  }
}

export function installViewer(
  args: string[], ipc: Pick<typeof ipcRenderer, 'on' | 'send' | 'invoke'>, bridge: Pick<typeof contextBridge, 'exposeInMainWorld'>,
  slots: SlotReader['receive'],
): SlotReader['receive'] {
  const viewer = args.includes(viewerIpc.argument)
  if (!viewer && !args.includes(viewerIpc.clockArgument)) return slots
  let control: ((message: Control) => void) | undefined
  let text: Parameters<NonNullable<ClockBridge['text']>>[0] | undefined
  let waiting: Exclude<PictureCommand, { kind: 'forget' }> | undefined
  let port: MessagePort | undefined
  let received: (() => void) | undefined
  let departing = false
  let current: Control = { kind: 'clear' }
  const stages = import.meta.env.VITE_WEFTCUT_E2E === '1' && viewer ? pictureRing<PreloadStage>() : undefined
  const receiver = viewer ? createReceiver(id => ipc.send(viewerIpc.release, id), (picture, bitmap, stage) => {
    if (!port) return bitmap.close()
    // ImageBitmap cannot cross contextBridge. Transfer one at a time so a
    // stalled page cannot accumulate an unbounded queue of converted images.
    if (stage) stage.posted = pictureNow()
    port.postMessage({ picture, bitmap } satisfies BitmapDelivery, [bitmap])
    return new Promise<void>(resolve => { received = resolve })
  }, stages) : undefined
  const observe = latest((sample: Observation) => ipc.invoke(viewerIpc.observe, sample))
  const api: ClockBridge = {
    connect(listener) {
      if (control) return
      control = listener
      if (viewer) {
        const { port1, port2 } = new MessageChannel()
        port = port1
        port.onmessage = () => { received?.(); received = undefined }
        window.postMessage(viewerIpc.port, '*', [port2])
      }
      control(current)
    },
    observe(sample) { void observe(sample) },
  }
  if (viewer) {
    const send = latest((args: Parameters<NonNullable<ClockBridge['summary']>>) => ipc.invoke(viewerIpc.summary, ...args))
    if (stages) api.preloadStages = () => stages.snapshot()
    api.text = receive => {
      text = receive
      if (waiting) receive(waiting)
      waiting = undefined
    }
    api.answerText = answer => { if (!departing) ipc.send(viewerIpc.text, answer) }
    api.availability = value => { if (!departing) ipc.send(viewerIpc.availability, value) }
    api.yielded = scope => { if (!departing) ipc.send(viewerIpc.yielded, scope) }
    api.summary = (...args) => { void send(args) }
  }
  bridge.exposeInMainWorld('__weftcutClock', api)
  ipc.on(viewerIpc.message, (_, message: ViewerMessage) => {
    if (message.kind === 'picture') void receiver?.bytes(message.picture, message.bytes)
    else if (message.kind === 'describe' || message.kind === 'raster' || message.kind === 'motifs' || message.kind === 'bake' || message.kind === 'forget') {
      // Until the first description is answered, main has no raster to pull.
      if (text) text(message)
      else if (message.kind !== 'forget') waiting = message
      else if (waiting && message.ids.includes(waiting.id)) waiting = undefined
    } else {
      current = message
      control?.(message)
    }
  })
  window.addEventListener('pagehide', () => {
    departing = true
    receiver?.close()
    received?.()
    port?.close()
    control?.({ kind: 'clear' })
  })
  if (!receiver) return slots
  return (texture, tag) => {
    const value = tag as TextureTag | undefined
    if (value?.type === viewerIpc.texture) void receiver.texture(texture, value.picture)
    else slots(texture, tag)
  }
}
