import { app, sharedTexture, type WebContents } from 'electron'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { pictureLimit, pictureNow, pictureRing, viewerIpc, type TextureTag, type ViewerRelease } from '../../../shared/nativeViewer'
import { importIOSurface, sendSharedPicture } from '../../frameCarrier/sharedTextureImport'
import type { Device } from './outputs'
import type { MainStage, ViewerPage } from './viewer'
import { resourceAllocation } from '../../../shared/resource-policy'
import { recordDiagnostic, recordDiagnosticFailure } from '../../diagnostics'
import { gpuBufferBudget } from '../../gpuBufferBudget'
import { killDecodeProbe, spawnDecodeProbe } from '../../macDecodeProbe'
import { previewGpuBudget } from '../../previewGpuBudget'
import { reserveResources, resourceSnapshot } from '../../resources'
import { startWorker, type Grant } from '../worker'
import { createPlayback, type Desktop } from '.'
import { inspectionResolver, type Hardware } from './hardware'
import { json } from './log'
import { openSurfaces } from './iosurface'
import { inspection, installation, preferredDelivery, viewer } from './policy'

type Inputs = Pick<Desktop, 'files' | 'project' | 'watchResolution' | 'motifStore'> & { read?(): Promise<unknown> } & Pick<Desktop['process'], 'guard' | 'release'> & Hardware & Device

// resourcesWaitForChange needs a revision the prebuilt addon's snapshot
// omits. Replace this sampler with the wait once the snapshot includes it.
function ledgerReleases() {
  const listeners = new Set<() => void>()
  let timer: ReturnType<typeof setInterval> | undefined
  let previous: number
  return (notify: () => void) => {
    listeners.add(notify)
    if (!timer) {
      previous = resourceSnapshot().reserved_mib
      timer = setInterval(() => {
        const current = resourceSnapshot().reserved_mib
        const decreased = current < previous
        previous = current
        if (decreased) for (const listener of listeners) listener()
      }, inspection.ledgerSampleMs)
    }
    return () => {
      listeners.delete(notify)
      if (!listeners.size) {
        clearInterval(timer)
        timer = undefined
      }
    }
  }
}

export function startInspection(inputs: Inputs, mode: '1' | 'viewer' | 'copy') {
  let editor: WebContents | undefined
  const installed = installation(resolve(import.meta.dirname, '../..'), process.platform, process.env)
  const preferred = preferredDelivery(process.platform, mode, !!inputs.luid, !!inputs.gpu)
  const page: ViewerPage | undefined = mode === '1' ? undefined : {
    gpu: inputs.gpu, luid: inputs.luid,
    send: message => editor!.send(viewerIpc.message, message),
    texture(picture, texture, released) {
      let frame
      try { frame = editor!.mainFrame }
      catch {
        released()
        return Promise.reject(Error('Viewer document unavailable'))
      }
      const importer = sharedTexture.importSharedTexture.bind(sharedTexture)
      return sendSharedPicture(
        picture.delivery === 'shared-iosurface' ? importIOSurface(importer, texture.handle) : importer,
        sharedTexture.sendSharedTexture.bind(sharedTexture),
        frame, texture, { type: viewerIpc.texture, picture } satisfies TextureTag, released,
      )
    },
  }
  const args = [page ? viewerIpc.argument : viewerIpc.clockArgument]
  const processHooks = { guard: inputs.guard, release: inputs.release }
  function probeFailure(reason: string) {
    const message = '[native-video] ' + reason
    console.warn(message)
    recordDiagnosticFailure('native-video', message)
  }
  let warnedUnguarded = false
  let resolveLane = inspectionResolver(inputs, {
    spawn() {
      const child = spawnDecodeProbe()
      child.once('spawn', () => {
        const pid = child.pid
        if (!pid) return
        try {
          if (inputs.guard(pid) === false) throw Error('Probe guard refused')
          child.once('exit', () => {
            try { inputs.release(pid) } catch (error) { probeFailure(String(error)) }
          })
        } catch (error) {
          if (!warnedUnguarded) {
            warnedUnguarded = true
            probeFailure(`Probe ${pid} is not guarded and may outlive the app (${String(error)})`)
          }
        }
      })
      return child
    },
    kill: killDecodeProbe, failure: probeFailure,
    reserve: () => reserveResources(inspection.probe.threads, inspection.probe.memoryMiB),
  })
  const test: Pick<Desktop, 'start' | 'documentEvent' | 'workerEvent' | 'capacityDenied' | 'wake' | 'offerSkipped' | 'epochBase'> = {}
  let request: ((session: string) => void) | undefined
  let yielded: ((scope: unknown) => void) | undefined
  if (process.env.WEFTCUT_E2E_BUILD === '1') {
    if (page) {
      // Exercise an epoch outside Number's exact range through the real
      // producer, both delivery paths and the test bridge on every seek.
      test.epochBase = 1n << 63n
    }
    // Keep playback evidence separate so polling the ordinary journal never
    // serializes a window of pictures.
    const pictures = page && pictureRing<MainStage>()
    const playback = pictures && {
      leadFrames: viewer.policy.leadFrames, pictureLimit,
      get pictures() { return pictures.snapshot().rows },
      get overwritten() { return pictures.overwritten },
      events: [] as unknown[], progress: [] as unknown[],
    }
    function append(rows: unknown[], row: object) {
      rows.push({ ...row, atMs: pictureNow() })
      if (rows.length > inspection.history) rows.shift()
    }
    const events: unknown[] = []
    const pids: number[] = []
    function record(event: { kind: string } & Record<string, unknown>) {
      if (playback && event.kind !== 'Picture') append(playback.events, event)
      events.push(event)
      if (events.length > inspection.history) events.shift()
    }
    if (!page) {
      const resolver = resolveLane
      resolveLane = async (request, signal) => {
        const result = await resolver(request, signal)
        if (!signal.aborted) record({ kind: 'Resolved', lane: result.ok && result.lane ? result.lane : 'sw' })
        return result
      }
    }
    test.documentEvent = event => {
      if (event.kind === 'Picture') record({ kind: event.kind, body: event.body })
      else if (event.kind === 'parked' || event.kind === 'resumed') record({ ...event, ...budgets() })
      else if (event.kind !== 'Settled') record(event)
    }
    let read: MainStage['publication'] | undefined
    let pipeMs: number | undefined
    // The ledger asks the governor before forwarding the same Planned body.
    const grants = new WeakMap<object, Pick<Grant, 'decoderThreads' | 'softwareThreads'>>()
    test.workerEvent = (worker, event) => {
      const { kind } = event
      if (kind === 'Planned') {
        const { scope, clips, delivery, sequences } = event.body
        record({ kind, scope, ...(sequences && { sequences }), slots: event.body.slots.length, ...grants.get(event.body),
          slotQuotes: event.body.slots,
          lanes: clips.map(c => c.decodePath.lane),
          worker, delivery, clips: clips.map(({ clipIndex, layerId, mediaId, decodePath }) =>
            ({ clipIndex, layerId, mediaId, lane: decodePath.lane })) })
      }
      if (kind === 'Settled') record({ kind, worker, exit: event.archive.exit })
      if (kind === 'Failure') record({ ...event, worker })
      if (!playback) return
      if (kind === 'Picture') {
        const atMs = pictureNow()
        const { scope, publication, selections, timing, inputs } = event.body
        const row = { atMs, worker, scope, publication, selections, timing, ...(inputs && { inputs }),
          pipeMs: publication === read ? pipeMs : undefined }
        pictures.push(row)
        page.stage = row
      }
      if (kind === 'Progress') {
        const { scope, counters } = event.body
        append(playback.progress, { worker, scope, counters })
      }
      if (kind === 'Ended' || kind === 'Refused' || kind === 'Invalid') {
        append(playback.events, { kind, worker, scope: event.body.scope,
          planDenial: 'planDenial' in event ? event.planDenial : undefined,
          reason: kind === 'Invalid' ? event.body.error : event.body.reason })
      }
      if (kind === 'Exit') append(playback.events, { kind, worker, exit: event.exit })
    }
    processHooks.guard = pid => { pids.push(pid); return inputs.guard(pid) }
    // A retiring launch can overlap its replacement. Guard order cannot identify a worker.
    test.start = host => {
      if (host.launch.delivery === 'bytes') host.launch.onPictureRead = (publication, elapsed) => {
        read = publication
        pipeMs = elapsed
      }
      const { worker } = host.launch
      return startWorker({
        ...host,
        guard(pid) {
          if (playback) append(playback.events, { kind: 'spawned', worker, pid })
          return host.guard!(pid)
        },
        governor: {
          ...host.governor,
          plan(quote, existing) {
            const answer = host.governor.plan(quote, existing)
            if ('decoderThreads' in answer) {
              const { decoderThreads, softwareThreads } = answer
              grants.set(quote, { decoderThreads, softwareThreads })
            }
            return answer
          },
        },
      })
    }
    let lastRequest: { session: string, sequence: number } | undefined
    request = session => { lastRequest = { session, sequence: (lastRequest?.sequence ?? 0) + 1 } }
    function budgets() {
      const { holders, reserved_mib: reservedMiB } = resourceSnapshot()
      return { preview: previewGpuBudget.snapshot(), buffers: gpuBufferBudget.snapshot(), reservedMiB, holders }
    }
    if (playback) {
      test.capacityDenied = (worker, scope, denial) =>
        append(playback.events, { kind: 'capacityDenied', worker, scope, denial, ...budgets() })
      test.wake = (worker, cause) => record({ kind: 'wake', worker, cause, ...budgets() })
      test.offerSkipped = (scope, reason, amounts, editor, blocked) =>
        record({ kind: 'offerSkipped', scope, reason, ...amounts, editor, blocked })
    }
    yielded = scope => record({ kind: 'yielded', scope, ...budgets() })
    Object.assign(app, { nativeVideoInspection: (section?: string) =>
      json(playback && section === 'playback' ? playback : { events, pids, lastRequest, delivery: host.delivery, adapterLuid: inputs.luid, ...budgets() }) })
  }

  const host = createPlayback({
    ...inputs, ...test, viewer: page, exists: existsSync,
    delivery: preferred === 'shared-iosurface' ? 'bytes' : preferred,
    control: message => editor!.send(viewerIpc.message, message),
    process: { ...installed, ...processHooks },
    openSurfaces: preferred === 'shared-iosurface' ? () => openSurfaces(installed.binary) : undefined,
    budgets: {
      preview: previewGpuBudget, buffers: gpuBufferBudget,
      resources: { reserve: reserveResources, snapshot: resourceSnapshot, onRelease: ledgerReleases(),
        limitMiB: () => resourceAllocation().work_mib },
    },
    resolve: resolveLane,
    log: {
      line: message => console.log(message),
      diagnostic: message => recordDiagnostic('native-video', message),
      failure: message => recordDiagnosticFailure('native-video', message),
    },
  })
  if (page && preferred !== 'bytes') app.on('child-process-gone', (_, details) => {
    if (details.type === 'GPU') host.gpuLost()
  })
  app.once('will-quit', host.quit)
  return {
    ...host,
    arguments: args,
    watch(contents: WebContents) {
      editor = contents
      const current = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) =>
        contents === editor && !!event.senderFrame && event.senderFrame === contents.mainFrame
      contents.ipc.handle(viewerIpc.observe, (event, value: unknown) => {
        if (current(event)) host.observe(value)
      })
      if (page) contents.ipc.handle(viewerIpc.summary, (event, scope: unknown, value: unknown) => {
        if (current(event)) host.summary(scope, value)
      })
      if (page) contents.ipc.on(viewerIpc.release, (event, id: ViewerRelease) => {
        if (current(event) && typeof id === 'string') host.acknowledge?.(id)
      })
      if (page) contents.ipc.on(viewerIpc.text, (event, answer: unknown) => {
        if (current(event)) host.textAnswer!(answer)
      })
      if (page && request) contents.ipc.on('decodeSession:cmd', (event, session: string, command: { type?: string }) => {
        if (current(event) && command?.type === 'request') request?.(session)
      })
      if (page) contents.ipc.on(viewerIpc.availability, (event, value: unknown) => {
        if (current(event)) host.availability(value)
      })
      if (page) contents.ipc.on(viewerIpc.yielded, (event, scope: unknown) => {
        if (!current(event)) return
        yielded?.(scope)
        host.yielded(scope)
      })
      contents.on('did-start-navigation', details => {
        if (details.isMainFrame && !details.isSameDocument) host.editorGone()
      })
      contents.on('render-process-gone', host.editorGone)
      contents.once('destroyed', host.editorGone)
      contents.on('did-finish-load', host.editorLoaded)
    },
  }
}
