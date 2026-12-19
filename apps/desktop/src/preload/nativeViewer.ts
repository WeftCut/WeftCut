import { contextBridge, ipcRenderer } from 'electron'
import type { NativeViewer, ViewerPicture, ViewerStats } from '../shared/nativeViewer'
import { createReadCompletionProof } from '../shared/readCompletion'
import { MotifReadBarrier } from './motifReadBarrier'
import type { SlotReader } from './slotReader'

export function connectNativeViewer(reader: SlotReader) {
  const prove = createReadCompletionProof()
  const barrier = new MotifReadBarrier(bitmap => !!prove(bitmap))
  let current: string | undefined
  let revision = 0
  let ready = false

  function end(key: string) {
    if (key !== current) return
    current = undefined
    ready = false
    window.postMessage({ viewerKey: key, end: true }, '*')
  }

  function close(key: string) {
    if (key !== current) return
    end(key)
    ipcRenderer.send('nativeVideo:close', key)
  }

  ipcRenderer.on('nativeVideo:end', (_, key: string) => end(key))
  ipcRenderer.on('nativeVideo:drop', (_, tag: string) => reader.drop(tag))
  ipcRenderer.on('nativeVideo:yield', (_, key: string) => {
    if (key === current) window.postMessage({ viewerKey: key, yieldDecoder: true }, '*')
  })
  ipcRenderer.on('nativeVideo:revision', (_, key: string, next: number) => {
    if (key !== current) return
    revision = next
    ready = false
    window.postMessage({ viewerKey: key, invalidate: true }, '*')
  })
  ipcRenderer.on('nativeVideo:ready', (_, key: string, next: number) => {
    if (key !== current || revision !== next) return
    ready = true
    window.postMessage({ viewerKey: key, ready: true }, '*')
  })
  ipcRenderer.on('nativeVideo:stats', (_, key: string, stats: ViewerStats) => {
    if (key === current) window.postMessage({ viewerKey: key, stats }, '*')
  })

  ipcRenderer.on('nativeVideo:picture', async (_, key: string, tag: string, version: number, picture: ViewerPicture) => {
    if (key !== current) return
    let bitmap: ImageBitmap | undefined
    try {
      if (version === revision) {
        if (picture.rgba) {
          const { width, height, pixels } = picture.rgba
          const bytes = new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength)
          bitmap = await createImageBitmap(new ImageData(bytes, width, height), {
            premultiplyAlpha: 'premultiply', colorSpaceConversion: 'none',
          })
        } else {
          bitmap = (await reader.read(tag, picture.slot!)).bitmap
          bitmap = await barrier.complete(bitmap)
        }
      }
      if (current !== key) return
      // A seek or revision can supersede an in-flight GPU read. Its proof
      // still releases exactly that publication, even when we discard it.
      ipcRenderer.send('nativeVideo:release', key, picture.ticket)
      if (version !== revision || !bitmap) return
      window.postMessage({ viewerKey: key, epoch: picture.epoch, positionUs: picture.positionUs, bitmap }, '*', [bitmap])
      bitmap = undefined
    } catch (error) {
      if (key === current) {
        console.warn('[native-video] Picture read failed', error)
        close(key)
      }
    } finally { bitmap?.close() }
  })

  const api: NativeViewer = {
    open(projectId, rootId) {
      if (current) close(current)
      const key = current = crypto.randomUUID()
      revision = 0
      ready = false
      ipcRenderer.send('nativeVideo:open', key, projectId, rootId)
      return key
    },
    observe(key, sample) {
      if (current === key && ready) ipcRenderer.send('nativeVideo:observe', key, revision, sample)
    },
    close,
  }
  contextBridge.exposeInMainWorld('nativeVideoViewer', api)
}
