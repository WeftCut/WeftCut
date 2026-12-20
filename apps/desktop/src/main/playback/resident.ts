import { randomUUID } from 'node:crypto'
import type { ViewerPicture, ViewerSample, ViewerStats } from '../../shared/nativeViewer'
import type { DecodePathMemory, SourceFailure } from './decode-path'
import { resourceAllocation } from '../../shared/resource-policy'
import { gpuBufferBudget } from '../gpuBufferBudget'
import { outputTextureBytes, sceneBytes, viewerCredits, type Plan } from './budget'
import { viewerMessages } from './framing'
import type { VideoSnapshot } from './snapshot'
import { spawnVideo } from './worker'

type Reply = (Plan & { retained: number[] }) | { type: 'unsupported'; reason: string } | { type: 'parked' | 'ready' }
type Failed = { type: 'failed' } & SourceFailure
type Event = Reply | Failed | ViewerPicture | ({ type: 'stats' } & ViewerStats) | { type: 'capacity' | 'retired'; slots: number[]; spare?: boolean }
type Output = { handles?: Buffer[]; release(): void }
type Allocate = (tag: string, plan: Plan) => Promise<Output>

/** One command changes the graph at a time. Clock, read and admission
 * events have independent lifetimes from that command. */
export function residentWorker(binary: string, dlls: string, memory: DecodePathMemory, picture: (tag: string, frame: ViewerPicture) => void, stats: (value: ViewerStats) => void = () => {}) {
  const child = spawnVideo(binary, dlls, ['--viewer'])
  const credits = viewerCredits()
  let scene: { bytes: number; release(): void } | undefined
  let target: { tag: string; width: number; height: number; copy: boolean; release(): void } | undefined
  let pending: { resolve(reply: Reply): void; reject(error: Error): void } | undefined
  let ended = false
  let updating = false
  const deferred: number[] = []
  let fault: Error | undefined
  let failure: Failed | undefined

  function fail(error: Error) {
    fault ??= error
    if (!ended && !child.killed) child.kill()
  }

  function send(value: unknown) {
    if (ended || fault) return
    child.stdin.write(JSON.stringify(value) + '\n')
  }

  function release(ticket: number) {
    if (updating) deferred.push(ticket)
    else send({ cmd: 'release', ticket })
  }

  function retire() {
    credits.clear()
    scene?.release()
    scene = undefined
    target?.release()
    target = undefined
    deferred.length = 0
  }

  child.once('error', fail)
  child.stdin.on('error', fail)
  child.stdout.on('error', fail)
  child.stderr.resume()
  // `close`, not `exit`: it follows the end of stdout, so a `failed` event the
  // worker wrote before dying is read before its exit is judged.
  const closed = new Promise<{ failure?: Failed }>(resolve => child.once('close', code => {
    ended = true
    if (code !== 0 && !child.killed && !failure) console.warn('[native-video] Viewer exited unexpectedly', code)
    pending?.reject(fault ?? Error(failure?.message ?? 'Native Viewer exited'))
    retire()
    resolve(failure ? { failure } : {})
  }))

  const consume = viewerMessages(
    () => target?.copy ? target.width * target.height * 4 : undefined,
    (header, pixels) => {
      const event = header as Event
      switch (event.type) {
        case 'picture':
          if (!target || updating) release(event.ticket)
          else {
            if (pixels) event.rgba = { width: target.width, height: target.height, pixels }
            picture(target.tag, event)
          }
          break
        case 'stats':
          stats({
            published: event.published,
            replaced: event.replaced,
            cancelled: event.cancelled,
            skipped: event.skipped,
            late: event.late,
            recoveryUs: event.recoveryUs,
          })
          break
        case 'capacity':
          send({ cmd: 'capacity', granted: credits.acquire(event.slots, event.spare) })
          break
        case 'retired':
          credits.release(event.slots, event.spare)
          break
        case 'failed':
          failure = event
          memory.failed(failure)
          console.warn('[native-video] source failed:', { source: failure.path, version: failure.version, decodePath: failure.decodePath, message: failure.message })
          pending?.reject(Error(failure.message))
          pending = undefined
          break
        default:
          if (!pending) throw Error('Unsolicited native response')
          pending.resolve(event)
          pending = undefined
      }
    },
  )
  child.stdout.on('data', (chunk: Buffer) => {
    try { consume(chunk) } catch (error) { fail(error as Error) }
  })

  async function request(value: unknown) {
    if (ended || fault || pending) throw fault ?? Error('Native Viewer unavailable')
    const timer = setTimeout(() => fail(Error('Native Viewer timed out')), 15_000)
    try {
      return await new Promise<Reply>((resolve, reject) => {
        pending = { resolve, reject }
        send(value)
      })
    } finally { clearTimeout(timer) }
  }

  async function stage(packet: VideoSnapshot, allocate: Allocate, beforeOpen?: (plan: Plan) => Promise<void>, signal?: AbortSignal): Promise<{ type: 'ready' } | { type: 'unsupported'; reason: string } | { type: 'failed'; message: string }> {
    updating = true
    let nextScene: typeof scene
    let replacement: typeof target
    try {
      const workers = resourceAllocation().task_threads
      const plan = await request({ cmd: 'stage', ...packet, workers })
      if (plan.type === 'unsupported') {
        console.warn('[native-video] unsupported stage:', plan.reason)
        return { type: 'unsupported', reason: plan.reason }
      }
      if (plan.type !== 'plan') throw Error('Missing native plan')
      if (!target && beforeOpen) await beforeOpen(plan)
      signal?.throwIfAborted()
      if (ended || fault) throw fault ?? Error('Native Viewer closed during admission')
      credits.reconcile(plan, plan.retained, workers)
      const bytes = sceneBytes(plan)
      if (bytes && bytes !== scene?.bytes) {
        const lease = gpuBufferBudget.reserve('preview', bytes)
        if (!lease) throw Error('No room for native scene textures')
        nextScene = { bytes, release: () => gpuBufferBudget.release(lease) }
      }
      const { width, height } = plan
      let viewer
      if (!target || target.width !== width || target.height !== height) {
        const lease = gpuBufferBudget.reserve('preview', outputTextureBytes(width, height))
        if (!lease) throw Error('No room for native render target')
        const tag = randomUUID()
        let output: Output
        try { output = await allocate(tag, plan) }
        catch (error) { gpuBufferBudget.release(lease); throw error }
        replacement = { tag, width, height, copy: !output.handles, release() {
          gpuBufferBudget.release(lease)
          output.release()
        } }
        if (output.handles) viewer = {
          pid: process.pid,
          handles: output.handles.map(handle => handle.readBigUInt64LE().toString()),
        }
      }
      signal?.throwIfAborted()
      if ((await request({ cmd: 'grant', workers, viewer })).type !== 'ready')
        throw Error('Missing native grant acknowledgment')
      if (bytes !== scene?.bytes) {
        scene?.release()
        scene = nextScene
        nextScene = undefined
      }
      if (replacement) {
        target?.release()
        target = replacement
        replacement = undefined
      }
      return { type: 'ready' }
    } catch (error) {
      fail(error as Error)
      await closed
      nextScene?.release()
      replacement?.release()
      if (failure) return { type: 'failed', message: failure.message }
      throw error
    } finally {
      updating = false
      for (const ticket of deferred.splice(0)) release(ticket)
    }
  }

  return {
    stage, release, closed,
    sample(sample: ViewerSample) {
      if (!updating) send({ ...sample, cmd: 'sample' })
    },
    async park() {
      updating = true
      try {
        if ((await request({ cmd: 'park' })).type !== 'parked') throw Error('Missing native park acknowledgment')
        retire()
      } catch (error) {
        fail(error as Error)
        await closed
      } finally { updating = false }
    },
    close() { if (!ended) child.kill() },
  }
}
