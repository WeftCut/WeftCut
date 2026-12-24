import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { expect, test, vi } from 'vitest'
import { setup } from '../governor/testing/budgets'
import { decode, type Body, type Json } from '../wire'
import { startWorker, type Archive, type Event } from '../worker'
import { ceilings, Clock, deadlines, launch, sample, spec } from '../worker/testing/scripted'
import { admission } from './admission'
import { openSurfaces } from './iosurface'
import { outputProvider } from './outputs'
import { installation, viewer } from './policy'

test.skipIf(process.platform !== 'darwin')('the installed addon supplies a real worker and returns its charges after Release',
  { timeout: 120_000 }, async context => {
    const installed = installation(process.cwd(), process.platform, process.env)
    const binary = process.env.WEFTCUT_VIDEO_HOST_BIN ?? installed.binary
    if (!isAbsolute(binary)) throw Error('WEFTCUT_VIDEO_HOST_BIN must be absolute')
    if (!existsSync(binary) || !existsSync(join(dirname(binary), 'weftcut-iosurface.node'))) {
      const reason = 'weftcut-video-host and its sibling weftcut-iosurface.node are required'
      if (process.env.WEFTCUT_REQUIRE_VIDEO_HOST === '1') throw Error(reason)
      context.skip(reason)
    }

    const project: Record<string, Json> = JSON.parse(readFileSync('native/video/tests/snapshot.json', 'utf8'))
    project.media_pool = { bars: {
      kind: 'Video', version: 'revision', decode_path: { lane: 'sw' },
      metadata: { video: { width: 192, height: 144, pix_fmt: 'yuv420p' } },
    } }
    const paths = { bars: resolve('native/media/tests/fixtures/tiny_h264_25.ts') }
    const delivery = 'shared-iosurface'
    const { snapshot, options } = setup()
    const before = snapshot()
    const channel = openSurfaces(binary)
    const { provider, sessions } = outputProvider(channel, { gpu: null, luid: null }, new Set())
    const governor = admission(options, delivery, vi.fn(), provider)
    const grants: Body<'Grant'>[] = []
    const released: bigint[] = []
    const events: Event[] = []
    let child: ChildProcess | undefined
    context.onTestFinished(() => {
      child?.kill('SIGKILL')
      governor.unsubscribe()
    })
    let settle!: (report: Archive) => void
    const settled = new Promise<Archive>(resolve => { settle = resolve })
    const worker = startWorker({
      ...installed, binary, governor, rendezvous: channel, launch: { ...launch, ...viewer.launch(delivery), delivery },
      after: new Clock().after, deadlines, queue: viewer.queue, tailBytes: 4096n, stderr() {},
      spawn(file, args, options) {
        const process = spawn(file, args, options)
        child = process
        const write = process.stdin.write.bind(process.stdin)
        vi.spyOn(process.stdin, 'write').mockImplementation((bytes: Buffer) => {
          const { header } = decode('main', bytes, ceilings)
          if (header.kind === 'Grant') grants.push(header.body)
          if (header.kind === 'Release') released.push(header.body.ticket)
          return write(bytes)
        })
        return process
      },
      event(event) {
        events.push(event)
        switch (event.kind) {
          case 'HelloAck': worker.stage({ ...spec, project, paths, requireHardware: true }); break
          case 'Ready': worker.observe(sample); break
          case 'Picture':
            event.release()
            worker.shutdown('done')
            break
          case 'Invalid': case 'Refused': case 'Ended': worker.shutdown('done'); break
          case 'Failure': child?.kill('SIGKILL'); break
          case 'Settled': settle(event.archive); break
        }
      },
    })
    const report = await settled
    expect(report.diagnosis, report.stderr).toBeUndefined()
    expect(report.exit).toEqual({ kind: 'clean', code: 0 })
    for (const kind of ['HelloAck', 'Planned', 'Ready', 'Picture']) {
      expect(events).toContainEqual(expect.objectContaining({ kind, body: expect.objectContaining({ delivery }) }))
    }
    expect(grants).toHaveLength(1)
    expect(grants[0].outputs.kind).toBe(delivery)
    const picture = events.find(e => e.kind === 'Picture')!
    expect(picture.bytes).toBeUndefined()
    expect(released).toContain(picture.body.publication.ticket)
    expect(report.retained).toEqual([])
    expect(sessions.size).toBe(0)
    expect(snapshot()).toEqual(before)
  })
