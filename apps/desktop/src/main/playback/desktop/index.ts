import { createDocument, type DocumentEvent, type DocumentHost, type ProjectSource } from '../document'
import type { GovernorOptions } from '../governor'
import { startWorker, type Event, type Host } from '../worker'
import { admission } from './admission'
import { proxyFiles, type Files } from './files'
import { json, playbackLog, type Log } from './log'
import { followPlayhead, type Read } from './playhead'
import { inspection } from './policy'

export interface Desktop {
  project(): ProjectSource | null
  read: Read
  files: Files
  resolve: DocumentHost['resolve']
  budgets: Pick<GovernorOptions, 'preview' | 'buffers' | 'resources'>
  process: Pick<Host, 'binary' | 'env' | 'spawn'> & Required<Pick<Host, 'guard' | 'release'>>
  exists(path: string): boolean
  log: Log
  start?: typeof startWorker
  documentEvent?(event: DocumentEvent): void
  workerEvent?(worker: bigint, event: Event): void
}

export function createInspection(desktop: Desktop) {
  const log = playbackLog(desktop.log)
  let watching = false
  let disabled = false
  let quitting = false
  let attached: ProjectSource | undefined
  let stopReading: (() => void) | undefined
  let unsubscribe: (() => void) | undefined
  let serial = 0n

  function detach() {
    log.cancel()
    stopReading?.()
    stopReading = undefined
    unsubscribe?.()
    unsubscribe = undefined
    attached = undefined
    document.detach()
  }

  function attach() {
    if (!watching || quitting || disabled || attached) return
    const project = desktop.project()
    if (!project) return
    if (!desktop.exists(desktop.process.binary)) {
      disabled = true
      log.line('Missing worker binary ' + desktop.process.binary, true)
      return
    }
    attached = project
    document.attach({
      snapshot: () => project.snapshot(),
      subscribe: change => project.subscribe(event => {
        if (event.replaced) detach()
        else change(event)
      }),
    })
  }

  const document = createDocument({
    mode: inspection.mode, shared: inspection.shared, requireHardware: inspection.requireHardware,
    policy: inspection.policy, defer: queueMicrotask,
    ...proxyFiles(desktop.files), resolve: desktop.resolve,
    launch(options, send) {
      const worker = ++serial
      const supervisor = log.launch(worker)
      unsubscribe?.()
      const governor = admission(desktop.budgets, options.transport, document.capacityChanged)
      unsubscribe = governor.unsubscribe
      let negotiated = false
      return (desktop.start ?? startWorker)({
        ...desktop.process, launch: { ...inspection.launch, ...options, worker },
        deadlines: inspection.deadlines, queue: inspection.queue, tailBytes: inspection.tailBytes,
        after(ms, run) {
          const timer = setTimeout(run, Number(ms))
          return () => clearTimeout(timer)
        },
        stderr: (line, truncated) => log.line(`worker=${worker} stderr ${line}${truncated ? '…' : ''}`),
        governor: {
          plan: governor.plan,
          capacity(question) {
            const answer = governor.capacity(question)
            if (!Array.isArray(answer)) {
              log.line(`worker=${worker} capacity ${json({ scope: question.scope, denial: answer })}`, true)
            }
            return answer
          },
        },
        event(event) {
          supervisor(event)
          desktop.workerEvent?.(worker, event)
          if (event.kind === 'HelloAck') negotiated = true
          const failedLaunch = event.kind === 'Failure' && !negotiated && worker === serial
          if (failedLaunch) disabled = true
          send(event)
          if (event.kind === 'Ended' || event.kind === 'Refused') governor.finished(event.body.scope.session)
          if (failedLaunch) detach()
        },
      })
    },
    event(event) {
      log.document(event)
      desktop.documentEvent?.(event)
      if ('view' in event) {
        stopReading?.()
        stopReading = event.kind === 'serving' && attached
          ? followPlayhead(attached.snapshot().root_id, desktop.read, document.observe) : undefined
      } else if (event.kind === 'Picture') event.release()
    },
  })

  return {
    editorLoaded() { watching = true; attach() },
    editorGone() { watching = false; detach() },
    workspaceChanging: detach,
    workspaceOpened: attach,
    filesChanged() { if (attached) document.reset() },
    quit() {
      quitting = true
      detach()
    },
  }
}
