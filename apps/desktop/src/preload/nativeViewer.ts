import { contextBridge, ipcRenderer } from 'electron'
import type { NativeViewer, ViewerSample } from '../shared/nativeViewer'
import { createReadCompletionProof } from '../shared/readCompletion'
import { MotifReadBarrier } from './motifReadBarrier'
import type { SlotReader } from './slotReader'

export function connectNativeViewer(reader: SlotReader) {
  const prove = createReadCompletionProof()
  const barrier = new MotifReadBarrier(bitmap => !!prove(bitmap))
  let current: string | undefined
  let busy = false

  function end(key: string, restart = false) {
    reader.drop(key)
    if (key !== current) return
    current = undefined
    window.postMessage({ viewerKey: key, end: true, restart }, '*')
  }

  function close(key: string) {
    if (key !== current) return
    end(key)
    ipcRenderer.send('nativeVideo:close', key)
  }

  ipcRenderer.on('nativeVideo:end', (_, key: string, restart: boolean) => end(key, restart))

  async function read(key: string, sample: ViewerSample) {
    let bitmap: ImageBitmap | undefined
    try {
      const positionUs = await ipcRenderer.invoke('nativeVideo:observe', key, sample)
      if (current !== key || positionUs === null) return
      bitmap = (await reader.read(key, 0)).bitmap
      bitmap = await barrier.complete(bitmap)
      if (current !== key) return
      window.postMessage({ viewerKey: key, epoch: sample.epoch, positionUs, bitmap }, '*', [bitmap])
      bitmap = undefined
    } catch (error) {
      if (key === current) {
        console.warn('[native-video] Slot read failed', error)
        close(key)
      }
    } finally {
      bitmap?.close()
      if (current === key) busy = false
    }
  }

  const api: NativeViewer = {
    open(projectId, rootId) {
      if (current) close(current)
      const key = current = crypto.randomUUID()
      busy = true
      void ipcRenderer.invoke('nativeVideo:open', key, projectId, rootId).then(opened => {
        if (!opened) end(key)
        else if (current === key) busy = false
      }).catch(() => close(key))
      return key
    },
    observe(key, sample) {
      if (current !== key || busy) return
      // Another observation grants permission to overwrite the slot.
      busy = true
      void read(key, sample)
    },
    close,
  }
  contextBridge.exposeInMainWorld('nativeVideoViewer', api)
}
