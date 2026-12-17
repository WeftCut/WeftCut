import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { ViewerSample } from '../../shared/nativeViewer'
import { reserveVideo, type Plan } from './budget'
import type { VideoSnapshot } from './snapshot'

export interface VideoFrameReport {
  type: 'frame'
  positionUs: number
  renderUs: number
  sources: { id: string; sourceUs: number; ptsUs: number }[]
}

type Reply = { type: 'picture'; positionUs: number } | { type: 'hold' } | Plan | { type: 'unsupported' | 'ready' } | VideoFrameReport
export interface VideoWorker {
  observe?(sample: ViewerSample): Promise<number | null>
  inspect(us: number): Promise<VideoFrameReport>
  close(): Promise<void>
}
type ViewerOutput = (plan: Plan) => Promise<{ handle: Buffer; release(): void }>
export type OpenWorker = (snapshot: VideoSnapshot, signal: AbortSignal, output?: ViewerOutput) => Promise<VideoWorker | null>

/** One private pipe per snapshot. Only main can name the executable and
 * media. One command at a time keeps frame reports paired with requests. */
export function nativeWorker(binary: string, dlls: string): OpenWorker {
  return async (snapshot, signal, output) => {
    signal.throwIfAborted()
    const child = spawn(binary, [], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PATH: dlls + ';' + process.env.PATH },
    })
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let lease: ReturnType<typeof reserveVideo> | undefined
    let slot: Awaited<ReturnType<ViewerOutput>> | undefined
    let ended = false
    let busy = false
    let fault: Error | undefined
    const stop = () => {
      if (!ended && !child.killed) child.kill()
    }
    function retire() {
      if (ended || child.killed || child.stdin.writableEnded) return
      if (busy) { stop(); return }
      child.stdin.end()
      const timer = setTimeout(stop, 2_000)
      child.once('close', () => clearTimeout(timer))
    }
    const fail = (error: Error) => { fault ??= error; stop() }
    child.once('error', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stderr.resume()
    signal.addEventListener('abort', retire, { once: true })
    const closed = new Promise<void>(resolve => child.once('close', () => {
      ended = true
      signal.removeEventListener('abort', retire)
      try { slot?.release() }
      catch (error) { console.warn('[native-video] Slot release failed', error) }
      lease?.release()
      resolve()
    }))
    const close = () => {
      retire()
      return closed
    }
    async function request(value: unknown): Promise<Reply> {
      signal.throwIfAborted()
      if (ended) throw fault ?? Error('Native video worker closed')
      if (busy) throw Error('Concurrent native video commands')
      busy = true
      const timer = setTimeout(() => fail(Error('Native video worker timed out')), 15_000)
      try {
        child.stdin.write(JSON.stringify(value) + '\n')
        const result = await lines.next()
        signal.throwIfAborted()
        if (result.done || fault) throw fault ?? Error('Native video worker exited')
        return JSON.parse(result.value) as Reply
      } finally {
        busy = false
        clearTimeout(timer)
      }
    }
    try {
      const plan = await request(snapshot)
      if (plan.type === 'unsupported') { await close(); return null }
      if (ended || plan.type !== 'plan') throw Error('Missing native video plan')
      lease = reserveVideo(plan)
      if (output) {
        const opened = await output(plan)
        if (ended) { opened.release(); throw Error('Worker exited during import') }
        slot = opened
      }
      const viewer = slot && { pid: process.pid, handle: slot.handle.readBigUInt64LE().toString() }
      if ((await request({ ...lease.grant, viewer })).type !== 'ready') throw Error('Native video open failed')
      return {
        async observe(sample) {
          const result = await request(sample)
          if (result.type === 'hold') return null
          if (result.type !== 'picture') throw Error('Missing native picture')
          return result.positionUs
        },
        async inspect(us) {
          const result = await request(us)
          if (result.type !== 'frame') throw Error('Missing native picture')
          return result
        },
        close,
      }
    } catch (error) {
      await close()
      throw error
    }
  }
}
