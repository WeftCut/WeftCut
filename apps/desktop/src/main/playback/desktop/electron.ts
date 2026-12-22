import { app, type WebContents } from 'electron'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { resourceAllocation } from '../../../shared/resource-policy'
import { recordDiagnostic, recordDiagnosticFailure } from '../../diagnostics'
import { gpuBufferBudget } from '../../gpuBufferBudget'
import { killDecodeProbe, spawnDecodeProbe } from '../../macDecodeProbe'
import { previewGpuBudget } from '../../previewGpuBudget'
import { reserveResources, resourceSnapshot } from '../../resources'
import { createInspection, type Desktop } from '.'
import { inspectionResolver, type Hardware } from './hardware'
import { json } from './log'
import { inspection, installation } from './policy'

type Inputs = Pick<Desktop, 'files' | 'project' | 'read'> & Pick<Desktop['process'], 'guard' | 'release'> & Hardware

export function startInspection(inputs: Inputs) {
  const processHooks = { guard: inputs.guard, release: inputs.release }
  const test: Pick<Desktop, 'documentEvent' | 'workerEvent'> = {}
  if (process.env.WEFTCUT_E2E_BUILD === '1') {
    const events: unknown[] = []
    const pids: number[] = []
    function record(event: unknown) {
      events.push(event)
      if (events.length > inspection.history) events.shift()
    }
    test.documentEvent = event => { if (event.kind !== 'Settled') record(event) }
    test.workerEvent = (worker, event) => {
      if (event.kind === 'Settled') record({ kind: event.kind, worker, exit: event.archive.exit })
      if (event.kind === 'Failure') record(event)
    }
    processHooks.guard = pid => { pids.push(pid); return inputs.guard(pid) }
    Object.assign(app, { nativeVideoInspection: () => json({
      events, pids, preview: previewGpuBudget.snapshot(), buffers: gpuBufferBudget.snapshot(),
      reservedMiB: resourceSnapshot().reserved_mib,
    }) })
  }

  function probeFailure(reason: string) {
    const message = '[native-video] ' + reason
    console.warn(message)
    recordDiagnosticFailure('native-video', message)
  }
  let warnedUnguarded = false
  const host = createInspection({
    ...inputs, ...test, exists: existsSync,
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
  app.once('will-quit', host.quit)
  return {
    ...host,
    watch(editor: WebContents) {
      editor.on('did-start-navigation', details => {
        if (details.isMainFrame && !details.isSameDocument) host.editorGone()
      })
      editor.on('render-process-gone', host.editorGone)
      editor.once('destroyed', host.editorGone)
      editor.on('did-finish-load', host.editorLoaded)
    },
  }
}
