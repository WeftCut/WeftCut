import { contextBridge, ipcRenderer, type SharedTextureImported } from 'electron'
import type { NativeDecodePaths, NativeViewer, ViewerPicture, ViewerStats, ViewerTextureTag } from '../shared/nativeViewer'

export function connectNativeViewer() {
  let current: string | undefined
  let revision = 0
  let ready = false

  function end(key: string, reason?: string) {
    if (key !== current) return
    current = undefined
    ready = false
    window.postMessage({ viewerKey: key, end: true, ...(reason === undefined ? {} : { reason }) }, '*')
  }

  function close(key: string) {
    if (key !== current) return
    end(key)
    ipcRenderer.send('nativeVideo:close', key)
  }

  ipcRenderer.on('nativeVideo:end', (_, key: string, reason?: string) => end(key, reason))
  ipcRenderer.on('nativeVideo:yield', (_, key: string) => {
    if (key === current) window.postMessage({ viewerKey: key, yieldDecoder: true }, '*')
  })
  ipcRenderer.on('nativeVideo:revision', (_, key: string, next: number) => {
    if (key !== current) return
    revision = next
    ready = false
    window.postMessage({ viewerKey: key, invalidate: true }, '*')
  })
  ipcRenderer.on('nativeVideo:ready', (_, key: string, next: number, paths: NativeDecodePaths) => {
    if (key !== current || revision !== next) return
    ready = true
    window.postMessage({ viewerKey: key, ready: true, decodePaths: paths }, '*')
  })
  ipcRenderer.on('nativeVideo:stats', (_, key: string, stats: ViewerStats) => {
    if (key === current) window.postMessage({ viewerKey: key, stats }, '*')
  })

  ipcRenderer.on('nativeVideo:picture', async (_, key: string, version: number, picture: ViewerPicture) => {
    if (key !== current) return
    let bitmap: ImageBitmap | undefined
    try {
      if (version === revision && picture.rgba) {
        const { width, height, pixels } = picture.rgba
        const bytes = new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength)
        bitmap = await createImageBitmap(new ImageData(bytes, width, height), {
          premultiplyAlpha: 'premultiply', colorSpaceConversion: 'none',
        })
      }
      if (current !== key) return
      // A revision can supersede an in-flight RGBA conversion; its ticket
      // still releases when that conversion finishes.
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

  async function receiveSharedPicture(texture: SharedTextureImported, value: unknown) {
    const tag = value as Partial<ViewerTextureTag> | undefined
    if (!tag || typeof tag.key !== 'string' || !Number.isSafeInteger(tag.revision)
      || !Number.isSafeInteger(tag.epoch) || !Number.isSafeInteger(tag.positionUs)
      || !Number.isSafeInteger(tag.ticket)) {
      texture.release()
      return
    }
    if (tag.key !== current || tag.revision !== revision) {
      texture.release()
      return
    }
    let frame: VideoFrame | undefined
    let bitmap: ImageBitmap | undefined
    try {
      frame = texture.getVideoFrame()
      bitmap = await createImageBitmap(frame)
    } catch (error) {
      if (tag.key === current) {
        console.warn('[native-video] Picture read failed', error)
        close(tag.key)
      }
    } finally {
      frame?.close()
      texture.release()
    }
    if (!bitmap) return
    if (tag.key !== current || tag.revision !== revision) {
      bitmap.close()
      return
    }
    window.postMessage({
      viewerKey: tag.key,
      epoch: tag.epoch,
      positionUs: tag.positionUs,
      bitmap,
    }, '*', [bitmap])
  }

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
  return receiveSharedPicture
}
