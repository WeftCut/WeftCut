import { ipcMain, type WebContents, type WebFrameMain } from 'electron'
import type { ViewerSample } from '../../shared/nativeViewer'
import { documentOwner } from '../frameCarrier/documentOwner'
import { importAndSend } from '../frameCarrier/sharedTextureImport'
import { gpuBufferBudget } from '../gpuBufferBudget'
import type { MotifNativeGpu } from '../motif/native'
import type { Plan } from './budget'
import type { InspectionDeps } from './inspection'
import { sameVideo, videoSnapshot } from './snapshot'
import type { VideoWorker } from './worker'

type ViewerDeps = Pick<InspectionDeps, 'actor' | 'probe' | 'open'> & {
  editor(): WebContents | undefined
  gpu: MotifNativeGpu
}

async function viewerOutput(gpu: MotifNativeGpu, frame: WebFrameMain, key: string, { width, height }: Plan) {
  const lease = gpuBufferBudget.reserve('preview', width * height * 4)
  if (!lease) throw Error('No room for native Viewer output')
  let pool: ReturnType<typeof gpu.openPool> | undefined
  // The worker and Chromium each own a reference. Either can retire first.
  let references = 1
  const release = () => {
    if (--references) return
    try { pool?.close() }
    catch (error) { console.warn('[native-video] Texture cleanup failed', error) }
    finally { gpuBufferBudget.release(lease) }
  }
  try {
    pool = gpu.openPool({ use: 'copy', width, height, format: 'rgba' })
    const handle = pool.handle()
    references++
    const imported = await importAndSend(frame, { width, height, handle, format: 'rgba' }, { key, slot: 0 }, release)
    return {
      handle,
      release() {
        try { imported.release() }
        catch (error) { console.warn('[native-video] Import release failed', error) }
        finally { release() }
      },
    }
  } catch (error) {
    release()
    throw error
  }
}

export function installViewer({ actor, probe, open, editor, gpu }: ViewerDeps) {
  let active: { frame: WebFrameMain; key: string; abort: AbortController; worker?: VideoWorker } | undefined
  let drained = Promise.resolve()

  function stop(restart = false) {
    const previous = active
    if (!previous) return
    active = undefined
    previous.abort.abort()
    const { frame, key, worker } = previous
    if (worker) drained = worker.close()
    if (!frame.isDestroyed() && !frame.detached) frame.send('nativeVideo:end', key, restart)
  }

  ipcMain.handle('nativeVideo:open', async (event, key: string, projectId, rootId) => {
    const frame = event.senderFrame
    if (!frame || event.sender !== editor() || frame !== event.sender.mainFrame) return null
    const project = actor.snapshot()
    if (project.project_id !== projectId || project.root_id !== rootId) return null
    stop()
    const abort = new AbortController()
    const { signal } = abort
    active = { frame, key, abort }
    const unsubscribe = actor.subscribe(({ replaced, new_snapshot }) => {
      if (replaced || !sameVideo(project, new_snapshot)) stop(true)
    })
    const untrack = documentOwner(event.sender).onGone(stop)
    signal.addEventListener('abort', () => { unsubscribe(); untrack() }, { once: true })
    const ready = drained.then(async () => {
      if (signal.aborted) return null
      const packet = await videoSnapshot(project, probe, signal)
      if (signal.aborted || !packet) return null
      const worker = await open(packet, signal, plan => viewerOutput(gpu, frame, key, plan))
      if (!worker || signal.aborted || !active) { await worker?.close(); return null }
      active.worker = worker
      return key
    }).catch(error => {
      if (!signal.aborted) console.warn('[native-video] Viewer unavailable', error)
      return null
    })
    drained = ready.then(() => {})
    const result = await ready
    if (!result && !signal.aborted) stop()
    return result
  })

  ipcMain.handle('nativeVideo:observe', async (event, key, sample: ViewerSample) => {
    const session = active
    if (!session || session.key !== key || session.frame !== event.senderFrame || !session.worker?.observe)
      return null
    try {
      const { epoch, audibleUs, observedUs, leadUs } = sample
      if (![epoch, audibleUs, observedUs, leadUs].every(n => Number.isSafeInteger(n) && n >= 0))
        throw Error('Invalid clock sample')
      const position = await session.worker.observe({ epoch, audibleUs, observedUs, leadUs })
      return active === session ? position : null
    } catch (error) {
      if (active === session) {
        console.warn('[native-video] Viewer stopped', error)
        stop()
      }
      return null
    }
  })
  ipcMain.on('nativeVideo:close', (event, key) => {
    if (active && active.frame === event.senderFrame && active.key === key) stop()
  })
  return { stop }
}
