import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { delimiter, isAbsolute, resolve } from 'node:path'
import { expect, test } from 'vitest'
import type { Json } from '../wire'
import { startWorker, type Archive } from '../worker'
import { Clock, deadlines, launch, sample, spec } from '../worker/testing/scripted'
import { setup } from './testing/budgets'

test('real inspection admits the video, lends a decoder and settles after park', { timeout: 100000 }, async context => {
  const binary = process.env.WEFTCUT_VIDEO_HOST_BIN ?? resolve('native/target/release/weftcut-video-host')
  if (!isAbsolute(binary)) throw Error('WEFTCUT_VIDEO_HOST_BIN must be absolute')
  if (!existsSync(binary)) {
    const reason = 'weftcut-video-host missing at the default or WEFTCUT_VIDEO_HOST_BIN path'
    if (process.env.WEFTCUT_REQUIRE_VIDEO_HOST === '1') throw Error(reason)
    context.skip(reason)
  }
  const project: Record<string, Json> = JSON.parse(readFileSync('native/video/tests/snapshot.json', 'utf8'))
  project.media_pool = { bars: {
    kind: 'Video', version: 'revision', decode_path: { lane: 'sw' },
    metadata: { video: { width: 192, height: 144, pix_fmt: 'yuv420p' } },
  } }
  const paths = { bars: resolve('native/media/tests/fixtures/tiny_h264_25.ts') }
  const { governor, snapshot } = setup()
  const before = snapshot()
  let child: ChildProcessWithoutNullStreams | undefined
  context.onTestFinished(() => { child?.kill('SIGKILL') })
  let finish!: (value: Archive) => void
  const settled = new Promise<Archive>(resolve => { finish = resolve })
  const events: string[] = []
  let quoted: number | undefined
  let atReady: ReturnType<typeof snapshot> | undefined
  let atInspection: ReturnType<typeof snapshot> | undefined
  const app = startWorker({
    binary, launch: { ...launch, mode: 'inspection' }, governor,
    env: { ...process.env, LD_LIBRARY_PATH: [resolve('resources/ffmpeg-lgpl/linux/lib'), process.env.LD_LIBRARY_PATH]
      .filter(Boolean).join(delimiter) },
    spawn(file, args, options) { return child = spawn(file, args, options) },
    after: new Clock().after, deadlines, queue: { records: 32, bytes: 16777216n }, tailBytes: 4096n, stderr() {},
    event(e) {
      if (e.kind !== 'Progress') events.push(e.kind)
      switch (e.kind) {
        case 'HelloAck': app.stage({ ...spec, project, paths }); break
        case 'Planned':
          quoted = Number(e.body.sceneBytes + e.body.targetBytes + e.body.outputBytes)
          break
        case 'Ready': atReady = snapshot(); app.observe(sample); break
        case 'Inspection': atInspection = snapshot(); app.park(); break
        case 'Parked': app.shutdown('done'); break
        case 'Invalid': case 'Refused': app.shutdown('rejected'); break
        case 'Ended': if (e.body.reason !== 'parked') app.shutdown('failed'); break
        case 'Failure': child?.kill('SIGKILL'); break
        case 'Settled': finish(e.archive); break
      }
    },
  })
  const report = await settled
  expect(report.exit, report.stderr).toEqual({ kind: 'clean', code: 0 })
  expect(report.diagnosis).toBeUndefined()
  expect(report.attempts[0]?.planDenial).toBeUndefined()
  expect(events).toEqual(['HelloAck', 'Planned', 'Ready', 'Inspection', 'Ended', 'Parked', 'Bye', 'Exit', 'Settled'])
  expect(atReady).toMatchObject({ buffers: { preview_bytes: quoted }, preview: before.preview })
  expect(atInspection?.preview).toEqual(before.preview)
  expect(atInspection!.buffers.preview_bytes).toBeGreaterThan(atReady!.buffers.preview_bytes)
  expect(atInspection!.held).toBeGreaterThan(atReady!.held)
  expect(report.attempts[0].finalCounters?.creditsGranted).toBeGreaterThan(0n)
  expect(snapshot()).toEqual(before)
})
