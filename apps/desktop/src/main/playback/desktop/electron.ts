import { app, sharedTexture, type WebContents } from 'electron'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { viewerIpc, type TextureTag, type ViewerRelease } from '../../../shared/nativeViewer'
import { sendSharedPicture } from '../../frameCarrier/sharedTextureImport'
import type { Device } from './outputs'
import type { ViewerPage } from './viewer'
import { resourceAllocation } from '../../../shared/resource-policy'
import { recordDiagnostic, recordDiagnosticFailure } from '../../diagnostics'
import { gpuBufferBudget } from '../../gpuBufferBudget'
import { killDecodeProbe, spawnDecodeProbe } from '../../macDecodeProbe'
import { previewGpuBudget } from '../../previewGpuBudget'
import { reserveResources, resourceSnapshot } from '../../resources'
import { createPlayback, type Desktop } from '.'
import { inspectionResolver, type Hardware } from './hardware'
import { json } from './log'
import { inspection, installation } from './policy'

type Inputs = Pick<Desktop, 'files' | 'project'> & { read?(): Promise<unknown> } & Pick<Desktop['process'], 'guard' | 'release'> & Hardware & Device

export function startInspection(inputs: Inputs, mode: '1' | 'viewer' | 'copy') {
  let editor: WebContents | undefined
  const shared = mode === 'viewer' && process.platform === 'win32'
  const page: ViewerPage | undefined = mode === '1' ? undefined : {
    shared, gpu: inputs.gpu, luid: inputs.luid,
    send: message => editor!.send(viewerIpc.message, message),
    texture(picture, texture, released) {
      let frame
      try { frame = editor!.mainFrame }
      catch {
        released()
        return Promise.reject(Error('Viewer document unavailable'))
      }
      return sendSharedPicture(
        sharedTexture.importSharedTexture.bind(sharedTexture), sharedTexture.sendSharedTexture.bind(sharedTexture),
        frame, texture, { type: viewerIpc.texture, picture } satisfies TextureTag, released,
      )
    },
  }
  const args = [page ? viewerIpc.argument : viewerIpc.clockArgument]
  const processHooks = { guard: inputs.guard, release: inputs.release }
  const test: Pick<Desktop, 'documentEvent' | 'workerEvent' | 'epochBase'> = {}
  let request: ((session: string) => void) | undefined
  let yielded: ((scope: unknown) => void) | undefined
  if (process.env.WEFTCUT_E2E_BUILD === '1') {
    if (page) {
      // Exercise an epoch outside Number's exact range through the real
      // producer, both delivery paths and the test bridge on every seek.
      test.epochBase = 1n << 63n
    }
    const events: unknown[] = []
    const pids: number[] = []
    function record(event: unknown) {
      events.push(event)
      if (events.length > inspection.history) events.shift()
    }
    test.documentEvent = event => {
      if (event.kind === 'Picture') record({ kind: event.kind, body: event.body })
      else if (event.kind === 'parked' || event.kind === 'resumed') record({ ...event, ...budgets() })
      else if (event.kind !== 'Settled') record(event)
    }
    test.workerEvent = (worker, event) => {
      if (event.kind === 'Planned') record({ kind: event.kind, scope: event.body.scope,
        lanes: event.body.clips.map(c => c.decodePath.lane) })
      if (event.kind === 'Settled') record({ kind: event.kind, worker, exit: event.archive.exit })
      if (event.kind === 'Failure') record(event)
    }
    processHooks.guard = pid => { pids.push(pid); return inputs.guard(pid) }
    let lastRequest: { session: string, sequence: number } | undefined
    request = session => { lastRequest = { session, sequence: (lastRequest?.sequence ?? 0) + 1 } }
    function budgets() {
      const { holders, reserved_mib: reservedMiB } = resourceSnapshot()
      return { preview: previewGpuBudget.snapshot(), buffers: gpuBufferBudget.snapshot(), reservedMiB, holders }
    }
    yielded = scope => record({ kind: 'yielded', scope, ...budgets() })
    Object.assign(app, { nativeVideoInspection: () => json({ events, pids, lastRequest, ...budgets() }) })
  }

  function probeFailure(reason: string) {
    const message = '[native-video] ' + reason
    console.warn(message)
    recordDiagnosticFailure('native-video', message)
  }
  let warnedUnguarded = false
  const host = createPlayback({
    ...inputs, ...test, viewer: page, exists: existsSync,
    control: message => editor!.send(viewerIpc.message, message),
    process: { ...installation(resolve(import.meta.dirname, '../..'), process.platform, process.env), ...processHooks },
    budgets: {
      preview: previewGpuBudget, buffers: gpuBufferBudget,
      resources: { reserve: reserveResources, snapshot: resourceSnapshot, limitMiB: () => resourceAllocation().work_mib },
    },
    resolve: inspectionResolver(inputs, {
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
    }),
    log: {
      line: message => console.log(message),
      diagnostic: message => recordDiagnostic('native-video', message),
      failure: message => recordDiagnosticFailure('native-video', message),
    },
  })
  if (page?.shared) app.on('child-process-gone', (_, details) => {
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
