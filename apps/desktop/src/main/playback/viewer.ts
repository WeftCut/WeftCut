import { ipcMain, sharedTexture, type WebContents, type WebFrameMain } from 'electron'
import { documentOwner } from '../frameCarrier/documentOwner'
import { sendSharedPicture, trackSharedOutput, type SlotTexture } from '../frameCarrier/sharedTextureImport'
import { onPreviewDecoderRetired, previewGpuBudget } from '../previewGpuBudget'
import { reserveResources } from '../resources'
import { MIB } from '../../shared/performance-settings'
import { gpuBufferBudget } from '../gpuBufferBudget'
import { NATIVE_VIEWER_OUTPUTS } from '../../shared/tuning'
import type { MotifNativeGpu } from '../motif/native'
import type { Plan } from './budget'
import type { InspectionDeps } from './inspection'
import { sameVideo, videoSnapshot } from './snapshot'
import { DecodePathMemory, type EngineTransport, type ResolveHardware } from './decode-path'
import { residentWorker } from './resident'
import type { NativeDecodePath, NativeDecodePaths, ViewerSample, ViewerStats, ViewerTextureTag } from '../../shared/nativeViewer'

type ViewerDeps = Pick<InspectionDeps, 'actor' | 'probe'> & {
  binary: string
  dlls: string
  transport: EngineTransport
  resolveHardware: ResolveHardware
  editor(): WebContents | undefined
  gpu: MotifNativeGpu | null | undefined
}

interface ViewerOutput {
  handles?: Buffer[]
  send?(frame: WebFrameMain, slot: number, tag: unknown, onAllReleased: () => void): Promise<void>
  release(): void
}

async function viewerOutput(gpu: ViewerDeps['gpu'], { width, height }: Plan): Promise<ViewerOutput> {
  if (!gpu) {
    // Padded readback and packed copies in the worker, main and preload.
    const pitch = Math.ceil(width * 4 / 256) * 256
    const staging = gpuBufferBudget.reserve('preview', pitch * height)
    if (!staging) throw Error('No room for native readback')
    try {
      const release = reserveResources(0, width * height * 4 * 3 / MIB)
      return { release() { release(); gpuBufferBudget.release(staging) } }
    } catch (error) { gpuBufferBudget.release(staging); throw error }
  }
  const leases: ReturnType<typeof gpuBufferBudget.reserve>[] = []
  const pools: ReturnType<typeof gpu.openPool>[] = []
  const lifetime = trackSharedOutput(() => {
    try {
      for (const pool of pools) {
        try { pool.close() }
        catch (error) { console.warn('[native-video] Texture cleanup failed', error) }
      }
    } finally {
      for (const lease of leases) gpuBufferBudget.release(lease)
    }
  })
  try {
    const handles: Buffer[] = []
    for (let slot = 0; slot < NATIVE_VIEWER_OUTPUTS; slot++) {
      const lease = gpuBufferBudget.reserve('preview', width * height * 4)
      if (!lease) throw Error('No room for native Viewer output')
      leases.push(lease)
      const pool = gpu.openPool({ use: 'copy', width, height, format: 'rgba' })
      pools.push(pool)
      handles.push(pool.handle())
    }
    return {
      handles,
      send(frame: WebFrameMain, slot: number, tag: unknown, onAllReleased: () => void) {
        const allReleased = lifetime.retain(onAllReleased)
        const texture: SlotTexture = { width, height, handle: handles[slot]!, format: 'rgba' }
        return sendSharedPicture(
          options => sharedTexture.importSharedTexture(options),
          (options, ...args) => sharedTexture.sendSharedTexture(options, ...args),
          frame,
          texture,
          tag,
          allReleased,
        )
      },
      release() {
        lifetime.releaseWorker()
      },
    }
  } catch (error) {
    lifetime.releaseWorker()
    throw error
  }
}

interface View {
  frame: WebFrameMain
  key: string
  abort: AbortController
  revision: number
  ready: boolean
  tickets: Set<number>
  host?: ReturnType<typeof residentWorker>
}

export function installViewer({ actor, probe, binary, dlls, transport, resolveHardware, editor, gpu }: ViewerDeps) {
  const decodePaths = new DecodePathMemory()
  let active: View | undefined
  let worker: ReturnType<typeof residentWorker> | undefined
  const outputs = new Map<string, ViewerOutput>()
  let idle = Promise.resolve()
  let disposed = false

  function post(view: View, channel: string, ...args: unknown[]) {
    if (!view.frame.isDestroyed() && !view.frame.detached) view.frame.send(channel, view.key, ...args)
  }

  function start() {
    const host = residentWorker(binary, dlls, decodePaths, (tag, picture) => {
      const view = active
      if (!view?.ready) { host.release(picture.ticket); return }
      if (!picture.rgba) {
        const output = outputs.get(tag)
        if (!output?.send) { host.close(); return }
        const pictureTag: ViewerTextureTag = {
          type: 'nativeVideo:picture',
          key: view.key,
          revision: view.revision,
          epoch: picture.epoch,
          positionUs: picture.positionUs,
          ticket: picture.ticket,
        }
        void output.send(view.frame, picture.slot!, pictureTag, () => host.release(picture.ticket)).catch(error => {
          console.warn('[native-video] Shared picture send failed', error)
        })
        return
      }
      view.tickets.add(picture.ticket)
      post(view, 'nativeVideo:picture', view.revision, picture)
    }, (stats: ViewerStats) => {
      const view = active
      if (view?.ready) post(view, 'nativeVideo:stats', stats)
    })
    void host.closed.then(result => {
      if (worker !== host) return
      worker = undefined
      if (active?.host === host) stop(result.failure?.message)
    })
    return host
  }

  function stop(reason?: string) {
    const view = active
    if (!view) return
    active = undefined
    view.abort.abort()
    idle = idle.then(async () => { await worker?.park() })
    post(view, 'nativeVideo:end', ...(reason === undefined ? [] : [reason]))
  }

  // During startup Pixi may own the only decoder. Wait for its actual
  // retirement on the carrier port before charging the native cursor.
  async function handoff(view: View, plan: Plan) {
    const area = plan.inputs.reduce((sum, [w, h]) => sum + w * h, 0)
    const fits = () => {
      const { sessions, codedPixelArea } = previewGpuBudget.snapshot()
      return sessions.used === 0 || (sessions.used + plan.inputs.length <= sessions.max
        && codedPixelArea.used + area <= codedPixelArea.max)
    }
    const { signal } = view.abort
    if (fits() || signal.aborted) return
    await new Promise<void>(resolve => {
      function finish() {
        unsubscribe()
        signal.removeEventListener('abort', finish)
        clearTimeout(timeout)
        resolve()
      }
      const unsubscribe = onPreviewDecoderRetired(() => { if (fits()) finish() })
      const timeout = setTimeout(finish, 1_000)
      signal.addEventListener('abort', finish, { once: true })
      post(view, 'nativeVideo:yield')
    })
  }

  function refresh(view: View) {
    const revision = ++view.revision
    view.ready = false
    post(view, 'nativeVideo:revision', revision)
    const current = () => !disposed && active === view && revision === view.revision
    idle = idle.then(async () => {
      if (!current()) return
      const packet = await videoSnapshot(actor.snapshot(), probe, view.abort.signal, transport, resolveHardware, decodePaths)
      if (!current()) return
      if (!packet) { stop(); return }
      const host = worker ??= start()
      view.host = host
      const staged = await host.stage(packet,
        async (tag, plan) => {
          const output = await viewerOutput(gpu, plan)
          outputs.set(tag, output)
          return {
            ...output,
            release() {
              if (outputs.get(tag) === output) outputs.delete(tag)
              output.release()
            },
          }
        },
        plan => handoff(view, plan), view.abort.signal)
      if (!current()) return
      if (staged.type === 'unsupported') { stop(staged.reason); return }
      if (staged.type === 'failed') { stop(staged.message); return }
      view.ready = true
      const namedPaths = Object.fromEntries(Object.entries(packet.project.media_pool as Record<string, { decode_path?: NativeDecodePath }>)
        .filter(([, media]) => media.decode_path !== undefined).map(([id, media]) => [id, media.decode_path])) as NativeDecodePaths
      post(view, 'nativeVideo:ready', revision, namedPaths)
    }).catch(error => {
      if (!current()) return
      console.warn('[native-video] Viewer unavailable', error)
      stop()
    })
  }

  ipcMain.on('nativeVideo:open', (event, key: string, projectId, rootId) => {
    const frame = event.senderFrame
    if (disposed || !frame || frame !== event.sender.mainFrame || typeof key !== 'string') return
    if (event.sender !== editor()) { frame.send('nativeVideo:end', key); return }
    let project = actor.snapshot()
    if (project.project_id !== projectId || project.root_id !== rootId) {
      frame.send('nativeVideo:end', key)
      return
    }
    stop()
    const abort = new AbortController()
    const view: View = { frame, key, abort, revision: 0, ready: false, tickets: new Set() }
    active = view
    const unsubscribe = actor.subscribe(({ replaced, new_snapshot }) => {
      const changed = replaced || !sameVideo(project, new_snapshot)
      project = new_snapshot
      if (project.project_id !== projectId || project.root_id !== rootId) stop()
      else if (changed) refresh(view)
    })
    const untrack = documentOwner(event.sender).onGone(stop)
    abort.signal.addEventListener('abort', () => { unsubscribe(); untrack() }, { once: true })
    refresh(view)
  })

  ipcMain.on('nativeVideo:observe', (event, key, revision, sample: ViewerSample) => {
    if (!active?.ready || active.key !== key || revision !== active.revision || active.frame !== event.senderFrame || !sample) return
    const { epoch, audibleUs, leadUs, playing } = sample
    if (![epoch, audibleUs, leadUs].every(n => Number.isSafeInteger(n) && n >= 0) || typeof playing !== 'boolean') return
    worker?.sample({ epoch, audibleUs, leadUs, playing })
  })

  ipcMain.on('nativeVideo:release', (event, key, ticket) => {
    if (!active || event.senderFrame !== active.frame || active.key !== key || !active.tickets.delete(ticket)) return
    worker?.release(ticket)
  })
  ipcMain.on('nativeVideo:close', (event, key) => {
    if (active && active.frame === event.senderFrame && active.key === key) stop()
  })
  return {
    stop,
    dispose() {
      disposed = true
      stop()
      worker?.close()
    },
  }
}
