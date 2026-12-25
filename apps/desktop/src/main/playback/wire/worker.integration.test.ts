import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { delimiter, isAbsolute, resolve } from 'node:path'
import { expect, test } from 'vitest'
import { maxProjectDepth, WireError } from './codec'
import type { End, Launch, WorkerHeader } from './link'
import type { Body, Json, Message } from './model'
import { connect } from './streams'

const binary = process.env.WEFTCUT_VIDEO_HOST_BIN ?? resolve('native/target/release/weftcut-video-host')
const clip = resolve('native/media/tests/fixtures/tiny_h264_25.ts')

function args({ worker, mode, delivery, limits }: Launch) {
  return [
    '--worker', String(worker), '--mode', mode, '--delivery', delivery,
    '--max-header-bytes', String(limits.maxHeaderBytes), '--max-payload-bytes', String(limits.maxPayloadBytes),
    '--store-bytes', '0', '--lifecycle', '64', '--progress', '2', '--pictures', '4', '--picture-bytes', '33177600',
    '--progress-us', '100000', '--retirement-ms', '30000', '--software-threads', '1',
    '--seek-seed-us', '1000000', '--seek-min-us', '250000', '--seek-max-us', '3000000', '--seek-history-weight', '3',
  ]
}

function stage(command: bigint): Message<'Stage'> {
  const project: Record<string, Json> = JSON.parse(readFileSync('native/video/tests/snapshot.json', 'utf8'))
  project.media_pool = { bars: {
    kind: 'Video', version: 'revision', decode_path: { lane: 'sw' },
    metadata: { video: { width: 192, height: 144, pix_fmt: 'yuv420p' } },
  } }
  return { kind: 'Stage', body: {
    pictures: [], sequences: [], command, view: 8n, revision: 8n + command, project, paths: { bars: clip },
    delivery: 'bytes', renderDivisor: 1, output: 'rgba8', requireHardware: false,
    policy: {
      pictureLead: 0, pictureBehind: 0, leadFrames: 0, observationExpiryUs: 1000000n, cutLookaheadUs: 0n,
      decodeAhead: false, prepareNext: false, gpuTimeoutMs: 10000,
    },
  } }
}

function grant(mode: Launch['mode'], p: Body<'Planned'>): Message<'Grant'> {
  const { scope, command, request, plan, width, height } = p
  const outputSet = 89n + command
  return { kind: 'Grant', body: {
    scope, command, request, plan, decoderThreads: 1, maxActiveDecoders: 1, allowSpare: false,
    retainedCredits: p.retained.map(r => r.credit), fixedReservation: 10n + command,
    outputs: mode === 'inspection' ? { kind: 'inspection', outputSet, count: 1 } : {
      kind: 'bytes', outputSet, width, height, format: 'rgba8', alpha: 'straight', count: 1,
      bytesPerOutput: p.outputBytes, reservationIds: [11n + command],
    },
  } }
}

function nestedStage(depth: number) {
  const intent = stage(1n)
  let project: Record<string, Json> = {}
  for (let level = 1; level < depth; level++) project = { child: project }
  intent.body.project = project
  return intent
}

for (const scenario of ['inspection', 'viewer', 'replacement', 'duplicate grant', 'project nesting'] as const) {
  test(`real worker over bytes with ${scenario}`, { timeout: 100000 }, async context => {
    if (!isAbsolute(binary)) throw new Error('WEFTCUT_VIDEO_HOST_BIN must be absolute')
    if (!existsSync(binary)) {
      const reason = 'weftcut-video-host missing at the default or WEFTCUT_VIDEO_HOST_BIN path'
      if (process.env.WEFTCUT_REQUIRE_VIDEO_HOST === '1') throw new Error(reason)
      return context.skip(reason)
    }
    const mode = scenario === 'viewer' ? 'viewer' : 'inspection'
    const launch: Launch = {
      worker: 29n, mode, delivery: 'bytes', limits: { maxHeaderBytes: 4194304, maxPayloadBytes: 8294400n },
    }
    const child = spawn(binary, args(launch), { env: {
      ...process.env, LD_LIBRARY_PATH: [resolve('resources/ffmpeg-lgpl/linux/lib'), process.env.LD_LIBRARY_PATH]
        .filter(Boolean).join(delimiter),
    } })
    const kill = () => { child.kill('SIGKILL') }
    context.onTestFinished(kill)
    const log: WorkerHeader[] = []
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    const deadline = setTimeout(kill, 90000)
    try {
      let end: End | undefined
      let credit = 20n
      let quote: Body<'Planned'> | undefined
      let pixels: Uint8Array | undefined
      let failure: unknown
      const fail = (error: unknown) => { failure ??= error; kill() }
      const link = connect(child.stdout, child.stdin, launch, {
        end(reason) { end = reason },
        io: fail,
        fault: fail,
        picture(_, size) {
          if (!quote || size !== quote.outputBytes) {
            fail(new Error('Unquoted payload size'))
            return null
          }
          pixels = new Uint8Array(Number(size))
          return pixels
        },
        record(h, payload, sender) {
          log.push(h)
          try {
            if (scenario === 'project nesting') {
              if (h.kind === 'HelloAck') {
                expect(() => sender.send(nestedStage(maxProjectDepth + 1))).toThrowError(
                  expect.objectContaining({ name: WireError.name, violation: 'json', path: expect.stringMatching(/^project\./) }))
                expect(sender.send(nestedStage(maxProjectDepth))).toBe(1n)
              } else if (h.kind === 'Invalid' || h.kind === 'Refused') {
                expect(h.body.command).toBe(1n)
                sender.send({ kind: 'Shutdown', body: { command: 81n, reason: 'complete' } })
              }
              return
            }
            switch (h.kind) {
              case 'HelloAck': sender.send(stage(1n)); break
              case 'Planned': {
                quote = h.body
                expect(quote.slots).toHaveLength(1)
                expect(quote.clips[0].path).toBe(clip)
                const answer = grant(mode, quote)
                sender.send(answer)
                if (scenario === 'duplicate grant') sender.send(answer)
                break
              }
              case 'Ready':
                if (scenario !== 'duplicate grant') sender.send({ kind: 'Observe', body: {
                  scope: h.body.scope, epoch: 1n, sequence: 1n, audibleUs: 0n, playing: false,
                  pageObservedUs: null, mainSendUs: null,
                } })
                break
              case 'Capacity':
                sender.send({ kind: 'CapacityAnswer', body: {
                  scope: h.body.scope, request: h.body.request, decision: { granted: h.body.slots.map(() => ++credit) },
                } })
                break
              case 'Inspection': case 'Picture': {
                expect(h.body.selections).toHaveLength(1)
                const { scope, publication } = h.body
                if (h.kind === 'Picture') {
                  expect(payload).toBe(pixels)
                  expect(payload?.some(byte => byte !== 0)).toBe(true)
                  expect(quote?.outputBytes).toBe(320n * 240n * 4n)
                  const { epoch, outputSet, output, ticket } = publication
                  sender.send({ kind: 'Release', body: { scope, epoch, outputSet, output, ticket } })
                } else expect(payload?.length).toBe(0)
                if (scenario === 'replacement' && quote?.command === 1n) sender.send(stage(2n))
                else sender.send({ kind: 'Park', body: { command: 1n, target: { scope } } })
                break
              }
              case 'Parked': sender.send({ kind: 'Shutdown', body: { command: 81n, reason: 'complete' } }); break
              case 'Invalid': case 'Refused': throw new Error(String(h.kind))
              case 'Ended':
                expect(h.body.reason).toBe(scenario === 'replacement' && h.body.command === 1n ? 'replaced' : 'parked')
                if (mode === 'viewer') expect(h.body.finalCounters.released).toBe(1n)
                break
            }
          } catch (error) { fail(error) }
        },
      })
      const code = await closed
      if (failure) throw failure
      const kinds = log.filter(h => h.kind !== 'Progress' && h.kind !== 'Retired').map(h => h.kind)
      if (scenario === 'duplicate grant') {
        expect(code, stderr).toBe(4)
        expect(link.terminal).toBe('protocolError')
        expect(log.at(-1)).toMatchObject({ kind: 'ProtocolError', body: { kind: 'answer' } })
        return
      }
      if (scenario === 'project nesting') {
        expect(kinds).toEqual(['HelloAck', expect.stringMatching(/^(Invalid|Refused)$/), 'Bye'])
      }
      expect(code, stderr).toBe(0)
      expect(end).toBe('bye')
      if (scenario === 'project nesting') return
      expect(kinds).toEqual([
        'HelloAck', 'Planned', 'Ready', 'Capacity', mode === 'viewer' ? 'Picture' : 'Inspection',
        ...(scenario === 'replacement' ? ['Planned', 'Ended', 'Ready', 'Inspection'] : []),
        'Ended', 'Parked', 'Bye',
      ])
      expect(log.at(-1)).toMatchObject({ body: { fatal: null, reportingFailed: false } })
      expect(log).toContainEqual(expect.objectContaining({
        kind: 'Retired', body: expect.objectContaining({ credits: [21n], scope: quote?.scope }),
      }))
    } finally {
      clearTimeout(deadline)
      kill()
      await closed
    }
  })
}
