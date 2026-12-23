import type { contextBridge, ipcRenderer, SharedTextureImported } from 'electron'
import {
  viewerIpc, type PictureIdentity, type ReadPicture, type TextureTag, type ViewerMessage, type ViewerRelease,
} from '../shared/nativeViewer'
import type { SlotReader } from './slotReader'

type Texture = Pick<SharedTextureImported, 'getVideoFrame' | 'release'>
type Held = {
  picture: PictureIdentity
  source: Uint8Array | Texture
  release(): void
}

export function createReceiver(acknowledge: (id: ViewerRelease) => void) {
  let held: Held | undefined
  let open = false
  let closed = false
  let through = 0n

  function drop() {
    const previous = held
    held = undefined
    try { previous?.release() } catch { /* renderer or GPU process gone */ }
  }

  function receive(picture: PictureIdentity, source: Held['source'], release: Held['release']) {
    // Shared sends can complete out of order and can cross a clear.
    if (!open || BigInt(picture.id) <= through) {
      try { release() } catch { /* renderer or GPU process gone */ }
      return
    }
    through = BigInt(picture.id)
    drop()
    held = { picture, source, release }
  }

  const read: ReadPicture = points => {
    if (!held) return null
    const { source, picture } = held
    const { width, height } = picture
    if (!points.length) return { ...picture, pixels: [] }
    if (source instanceof Uint8Array) {
      const pixels = points.map(([x, y]) => {
        const offset = 4 * (y * width + x)
        return Array.from(source.subarray(offset, offset + 4))
      })
      return { ...picture, pixels }
    }
    const frame = source.getVideoFrame()
    try {
      const canvas = new OffscreenCanvas(width, height)
      const context = canvas.getContext('2d')!
      context.drawImage(frame, 0, 0)
      const pixels = points.map(([x, y]) => Array.from(context.getImageData(x, y, 1, 1).data))
      return { ...picture, pixels }
    } finally { frame.close() }
  }

  return {
    read,
    message(message: ViewerMessage) {
      if (message.kind === 'picture') {
        receive(message.picture, message.bytes, () => acknowledge(message.picture.id))
        return
      }
      if (message.kind === 'open' && !closed) open = true
      const last = BigInt(message.through)
      if (last < through) return
      through = last
      drop()
    },
    texture(texture: Texture, picture: PictureIdentity) {
      receive(picture, texture, () => texture.release())
    },
    close() { closed = true; open = false; drop() },
  }
}

export function installViewer(
  args: string[], ipc: Pick<typeof ipcRenderer, 'on' | 'send'>, bridge: Pick<typeof contextBridge, 'exposeInMainWorld'>,
  slots: SlotReader['receive'],
): SlotReader['receive'] {
  if (!args.includes(viewerIpc.argument)) return slots
  const page = createReceiver(id => ipc.send(viewerIpc.release, id))
  ipc.on(viewerIpc.message, (_, message: ViewerMessage) => page.message(message))
  window.addEventListener('pagehide', page.close)
  if (args.includes(viewerIpc.testArgument)) bridge.exposeInMainWorld('__weftcutReadPicture', page.read)
  return (texture, tag) => {
    const value = tag as TextureTag | undefined
    if (value?.type === viewerIpc.texture) page.texture(texture, value.picture)
    else slots(texture, tag)
  }
}
