import { delimiter, join } from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { reserveVideo, type Plan } from './budget'
import type { VideoSnapshot } from './snapshot'

export interface VideoFrameReport {
  type: 'frame'
  positionUs: number
  renderUs: number
  sources: { id: string; sourceUs: number; ptsUs: number }[]
}

type Reply = Plan | { type: 'unsupported'; reason: string } | { type: 'ready' } | VideoFrameReport
export interface VideoWorker {
  inspect(us: number): Promise<VideoFrameReport>
  close(): Promise<void>
}
export type OpenWorker = (snapshot: VideoSnapshot, signal: AbortSignal) => Promise<VideoWorker | null>

export function videoPaths(desktop: string) {
  const win = process.platform === 'win32'
  const platform = win ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux'
  return {
    binary: join(desktop, 'native/target/release', win ? 'weftcut-video-host.exe' : 'weftcut-video-host'),
    dlls: join(desktop, 'resources/ffmpeg-lgpl', platform, win ? 'bin' : 'lib'),
  }
}

export function spawnVideo(binary: string, dlls: string, args: string[]) {
  const variable = process.platform === 'win32' ? 'PATH' : process.platform === 'darwin' ? 'DYLD_LIBRARY_PATH' : 'LD_LIBRARY_PATH'
  return spawn(binary, args, {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, [variable]: [dlls, process.env[variable]].filter(Boolean).join(delimiter) },
  })
}

/** One private pipe per snapshot. Only main can name the executable and
 * media. One command at a time keeps frame reports paired with requests. */
export function nativeWorker(binary: string, dlls: string): OpenWorker {
  return async (snapshot, signal) => {
    signal.throwIfAborted()
    const child = spawnVideo(binary, dlls, [])
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let lease: ReturnType<typeof reserveVideo> | undefined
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
      if (plan.type === 'unsupported') {
        console.warn('[native-video] unsupported stage:', plan.reason)
        await close()
        return null
      }
      if (ended || plan.type !== 'plan') throw Error('Missing native video plan')
      lease = reserveVideo(plan)
      if ((await request(lease.grant)).type !== 'ready') throw Error('Native video open failed')
      return {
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
