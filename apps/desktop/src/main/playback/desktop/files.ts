import type { PoolFilesFs } from '../../state/poolFiles'
import type { DocumentHost, FileFacts } from '../document'
import { inspection } from './policy'

export interface Files {
  statAsync: PoolFilesFs['statAsync']
  probeMedia(path: string): Promise<string>
}

// Native media probes carry the workspace generation but cannot be
// interrupted by JS. Disconnect the entire queue on supersession, including
// its running waits, so a slow old file cannot block a new view.
function queue(signal: AbortSignal) {
  const waiting: (() => void)[] = []
  const pending = new Set<(reason: unknown) => void>()
  let running = 0
  signal.addEventListener('abort', () => {
    waiting.length = 0
    for (const reject of pending) reject(signal.reason)
    pending.clear()
  }, { once: true })
  return <T>(work: () => Promise<T>) => new Promise<T>((resolve, reject) => {
    signal.throwIfAborted()
    pending.add(reject)
    function start() {
      running++
      void work().then(resolve, reject).finally(() => {
        pending.delete(reject)
        running--
        waiting.shift()?.()
      })
    }
    if (running < inspection.proxyConcurrency) start()
    else waiting.push(start)
  })
}

export function proxyFiles(files: Files): Pick<DocumentHost, 'stat' | 'probe'> {
  const queues = new WeakMap<AbortSignal, ReturnType<typeof queue>>()
  function run(signal: AbortSignal) {
    const submit = queues.get(signal) ?? queue(signal)
    queues.set(signal, submit)
    return submit
  }
  return {
    stat: (path, signal) => run(signal)(async () => files.statAsync(path)),
    probe: (path, signal) => run(signal)(async () => {
      const json = await files.probeMedia(path)
      signal.throwIfAborted()
      return JSON.parse(json) as FileFacts
    }),
  }
}
