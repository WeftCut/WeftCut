import { existsSync, renameSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'
import { expect, test, vi } from 'vitest'
import type { PlaybackResolution } from '../../../shared/app-settings'
import { hashCacheKey } from '../../../shared/motifs/cacheKey'
import { motifFrameStem } from '../../motif/frameAddress'
import { mkProject, root } from '../../state/__tests__/fixtures/project'
import { seededGen } from '../../state/ids'
import { applyAddLayer } from '../../state/mutations/add'
import { motifLayerParams } from '../../state/mutations/motif'
import type { DocumentEvent } from '../document'
import { Script } from '../document/testing/fixture'
import { setup } from '../governor/testing/budgets'
import { createPlayback } from '.'
import { installation } from './policy'
import { bakeStore } from './testing/motif'

// One four-row band, WCMFRM03. A single bright corner distinguishes the
// reader's box filter from sampling the full raster at the output centres.
function frame(level: number) {
  const pixels = Buffer.alloc(64, Buffer.from([level, 0, 0, 255]))
  pixels[1] = 240
  const band = zstdCompressSync(pixels, { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  const header = Buffer.alloc(24)
  header.write('WCMFRM03')
  for (const [i, n] of [4, 4, 1, band.length].entries()) header.writeUInt32LE(n, 8 + 4 * i)
  return Buffer.concat([header, band])
}

test('desktop stages only drawn Motif frames over the real wire, reuses resident frames and recovers a missing file',
  { timeout: 120_000 }, async context => {
    const installed = installation(process.cwd(), process.platform, process.env)
    const binary = process.env.WEFTCUT_VIDEO_HOST_BIN ?? installed.binary
    if (!isAbsolute(binary)) throw Error('WEFTCUT_VIDEO_HOST_BIN must be absolute')
    if (!existsSync(binary)) {
      if (process.env.WEFTCUT_REQUIRE_VIDEO_HOST === '1') throw Error('weftcut-video-host missing')
      context.skip('weftcut-video-host missing')
    }
    const cacheKey = 'pattern'
    const bake = bakeStore(cacheKey)
    await bake.write(cacheKey, 0, frame(20))
    await bake.write(cacheKey, 2, frame(80))
    await bake.write(cacheKey, 1, frame(40))
    await bake.discover()
    const file = motifFrameStem(bake.root, hashCacheKey(cacheKey), 1) + '.wfrm'
    renameSync(file, file + '.lost')
    const report = vi.spyOn(bake.store, 'reportMiss')
    const id = seededGen()
    const grid = { num: 10, den: 1 }
    const p = mkProject({ idGen: id, root: { width: 4, height: 4, fps: grid } })
    p.motifs.pattern = { uid: id(), revision: null, from: null }
    const layer = applyAddLayer(p, id, root(p).tracks[0].id, motifLayerParams('pattern', {}, [4, 4]), 0, 400_000)
    const script = new Script(p)
    const results: (number[] | DocumentEvent)[] = []
    const workers = new Set<bigint>()
    let resolution!: (setting: PlaybackResolution) => void
    let settled!: () => void
    const closed = new Promise<void>(resolve => { settled = resolve })
    const inventories: number[][] = []
    bake.capture.persist.mockImplementation(address => bake.write(cacheKey, address.frame, frame(40)))
    const host = createPlayback({
      motifStore: bake.motifStore, delivery: 'bytes', project: () => script, exists: existsSync, budgets: setup().options,
      process: { ...installed, binary, guard() {}, release() {} },
      files: { statAsync: vi.fn(), probeMedia: vi.fn() }, resolve: vi.fn(),
      watchResolution(change) { resolution = change },
      viewer: { gpu: null, luid: null, texture: vi.fn(), send(message) {
        if (message.kind === 'motifs') host.textAnswer!({ kind: 'sequences', id: message.id, decisions: [{
          cacheKey, width: 4, height: 4, frames: 10, grid,
          startUs: { num: 100_000, den: 3 }, rate: { num: 2, den: 3 },
        }] })
        if (message.kind === 'bake') {
          inventories.push(bake.workspace.snapshot().coverage[cacheKey])
          const ref = { cacheKey: message.cacheKey, hash: hashCacheKey(message.cacheKey) }
          void bake.workspace.reconcile({ generation: 1, live: [ref], contents: [], collect: false,
            playback: { id: message.id, content: { ...ref, contentFrames: 10, capture: {
              motifId: 'pattern', contentHash: '', propsJson: '{}', width: 4, height: 4,
              fpsNum: grid.num, fpsDen: grid.den, durationS: 1,
            } } } })
        }
        if (message.kind === 'picture') {
          results.push([message.picture.width, message.picture.height, ...message.bytes.slice(0, 4)])
          host.acknowledge!(message.picture.id)
        }
      } },
      control(message) {
        if (message.kind !== 'open') return
        const { view, revision, firstEpoch, root } = message
        host.observe({ kind: 'position', playing: false, view, revision, firstEpoch, root,
          epoch: firstEpoch, sequence: '1', pageObservedUs: '1', audibleUs: '100000' })
      },
      documentEvent(e) {
        if (e.kind === 'refused' || e.kind === 'failed' || e.kind === 'denied') results.push(e)
      },
      workerEvent(worker, e) {
        workers.add(worker)
        if (e.kind === 'Settled') settled()
      },
      log: { line() {}, diagnostic() {}, failure() {} },
    })
    context.onTestFinished(() => host.quit())
    async function next() {
      await vi.waitFor(() => expect(results.length).toBeGreaterThan(0), { timeout: 60_000 })
      return results.shift()
    }
    host.editorLoaded()
    const absence = { kind: 'refused', reason: { refused: { absent: { key: 1n, layer, ranges: [{ start: 1, end: 2 }] } } } }
    expect(await next()).toMatchObject(absence)
    expect(report).toHaveBeenCalledExactlyOnceWith(hashCacheKey(cacheKey), 1)
    expect(inventories.shift()).toEqual([0, 2])
    expect(await next()).toEqual([4, 4, 40, 240, 0, 255])
    renameSync(file, file + '.held')
    script.edit(project => { root(project).duration_us += 100_000 })
    expect(await next()).toEqual([4, 4, 40, 240, 0, 255])
    resolution('half')
    expect(await next()).toMatchObject(absence)
    expect(inventories.shift()).toEqual([0, 2])
    expect(await next()).toEqual([2, 2, 40, 60, 0, 255])
    resolution('quarter')
    expect(await next()).toEqual([1, 1, 40, 15, 0, 255])
    host.quit()
    await closed
    expect(workers.size).toBe(1)
    expect(bake.capture.persist.mock.calls.map(([address]) => address))
      .toEqual(report.mock.calls.map(([hash, frame]) => ({ hash, frame })))
  })
