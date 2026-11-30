import { afterEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { MotifFrameStore, type MotifTextureLane } from './frameStore'
import { MotifError } from '../../shared/motifs/errors'
import { MOTIF_LIMITS } from '../../shared/motifs/limits'

const roots: string[] = []
const hash = 'a'.repeat(32)
const texture = { kind: 'texture', key: 'motif-key', token: 'lease' } as const
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'motif-store-test-'))
  roots.push(root)
  const changed = vi.fn()
  const gpu = vi.fn<MotifTextureLane['upload']>(async () => texture)
  return { root, changed, gpu, store: new MotifFrameStore(async () => root, changed) }
}
/** A lane that is on for the document, at generation 3. */
const on = (upload: MotifTextureLane['upload']): MotifTextureLane => ({ generation: 3, available: true, upload })
/** A `.wfrm` header (magic, width, height) padded to the minimum frame size. */
function frameHeader(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(68)
  bytes.write('WCMFRM03'); bytes.writeUInt32LE(width, 8); bytes.writeUInt32LE(height, 12)
  return bytes
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))) })

describe('MotifFrameStore', () => {
  it.each([
    [3840, 2160, 1, 3840, 2160], [3840, 2160, 2, 1920, 1080], [3840, 2160, 4, 960, 540],
    [3841, 2161, 1, 3841, 2161], [3841, 2161, 2, 1921, 1081], [3841, 2161, 4, 961, 541],
    [1, 1, 4, 1, 1], [5, 3, 2, 3, 2], [8192, 8192, 4, 2048, 2048],
  ] as const)('uploads %ix%i at 1/%i into a %ix%i texture', async (width, height, div, scaledWidth, scaledHeight) => {
    const { root, store, gpu, changed } = await fixture()
    await (await store.prepareWrite(hash, 3))!.encoded(frameHeader(width, height))
    changed.mockClear()
    expect(await store.readTexture(hash, 3, div, on(gpu))).toEqual(texture)
    expect(gpu).toHaveBeenCalledExactlyOnceWith(path.join(root, 'Cache', 'raster', hash, '3.wfrm'), scaledWidth, scaledHeight, div)
    expect(changed).not.toHaveBeenCalled()
  })

  it('reads an absent frame as a miss without touching the texture lane', async () => {
    const { store, gpu, changed } = await fixture()
    expect(await store.readTexture(hash, 0, 1, on(gpu))).toBeNull()
    expect(gpu).not.toHaveBeenCalled()
    expect(changed.mock.calls).toEqual([[hash, 0, false]])
  })

  it.each([
    ['a short file', Buffer.from('WCMFRM03')],
    ['a former format', Buffer.concat([Buffer.from('WCMFRM02'), frameHeader(2, 2).subarray(8)])],
    ['a zero width', frameHeader(0, 2)],
    ['a width beyond the frame limit', frameHeader(MOTIF_LIMITS.maxDimension + 1, 2)],
    ['a height beyond the frame limit', frameHeader(2, MOTIF_LIMITS.maxDimension + 1)],
  ])('reads a bad header (%s) as a miss', async (_, bytes) => {
    const { store, gpu, changed } = await fixture()
    await (await store.prepareWrite(hash, 1))!.encoded(bytes)
    changed.mockClear()
    expect(await store.readTexture(hash, 1, 2, on(gpu))).toBeNull()
    expect(gpu).not.toHaveBeenCalled()
    expect(changed.mock.calls).toEqual([[hash, 1, false]])
  })

  it.each([
    'Restored data doesn\'t match checksum',
    'scaled frame 1920x1080 does not fit the 1921x1081 pool',
  ])('takes a native file failure from the upload as a miss: %s', async message => {
    const { store, gpu, changed } = await fixture()
    await (await store.prepareWrite(hash, 2))!.encoded(frameHeader(3840, 2160))
    changed.mockClear()
    gpu.mockRejectedValueOnce(new MotifError('miss', message))
    expect(await store.readTexture(hash, 2, 2, on(gpu))).toBeNull()
    expect(changed.mock.calls).toEqual([[hash, 2, false]])
  })

  it('keeps a frame in coverage when the texture lane is unavailable', async () => {
    const { store, gpu, changed } = await fixture()
    await (await store.prepareWrite(hash, 2))!.encoded(frameHeader(16, 16))
    changed.mockClear()
    gpu.mockResolvedValueOnce({ kind: 'unavailable', reason: 'read', generation: 3 })
    expect(await store.readTexture(hash, 2, 1, on(gpu))).toEqual({ kind: 'unavailable', reason: 'read', generation: 3 })
    expect(changed).not.toHaveBeenCalled()
  })

  it('answers a document whose lane is off before opening the file', async () => {
    const { store, gpu, changed } = await fixture()
    await (await store.prepareWrite(hash, 2))!.encoded(frameHeader(16, 16))
    changed.mockClear()
    const open = vi.spyOn(fs, 'open')
    try {
      expect(await store.readTexture(hash, 2, 1, { ...on(gpu), available: false })).toEqual({ kind: 'unavailable', reason: 'lane', generation: 3 })
      expect(open).not.toHaveBeenCalled()
    } finally { open.mockRestore() }
    expect(gpu).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
  })

  it('passes a closed consumer through as an error, not a miss', async () => {
    const { store, gpu, changed } = await fixture()
    await (await store.prepareWrite(hash, 2))!.encoded(frameHeader(16, 16))
    changed.mockClear()
    gpu.mockRejectedValueOnce(new MotifError('closed', 'Motif consumer closed'))
    await expect(store.readTexture(hash, 2, 1, on(gpu))).rejects.toMatchObject({ code: 'closed' })
    expect(changed).not.toHaveBeenCalled()
  })

  it.each(['EBUSY', 'EPERM', 'EACCES'])('sends a frame whose header is held (%s) to the utility lane and keeps it', async code => {
    const { store, gpu, changed } = await fixture()
    await (await store.prepareWrite(hash, 2))!.encoded(frameHeader(16, 16))
    changed.mockClear()
    const open = vi.spyOn(fs, 'open').mockRejectedValueOnce(Object.assign(new Error('held'), { code }))
    try {
      expect(await store.readTexture(hash, 2, 1, on(gpu))).toEqual({ kind: 'unavailable', reason: 'read', generation: 3 })
    } finally { open.mockRestore() }
    expect(gpu).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
  })

  it('codes a full disk as disk and keeps the queue usable', async () => {
    const { store } = await fixture()
    const writeFile = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(Object.assign(new Error('no space'), { code: 'ENOSPC' }))
    try {
      await expect((await store.prepareWrite(hash, 3))!.encoded(frameHeader(2, 2))).rejects.toMatchObject({ code: 'disk' })
    } finally { writeFile.mockRestore() }
    await (await store.prepareWrite(hash, 3))!.encoded(frameHeader(2, 2))
    expect(await store.has(hash, 3)).toBe(true)
  })

  it('stores a frame with one write and one rename, making its directory only when it is missing', async () => {
    const { root, store } = await fixture()
    const mkdir = vi.spyOn(fs, 'mkdir')
    const rm = vi.spyOn(fs, 'rm')
    try {
      await (await store.prepareWrite(hash, 0))!.encoded(frameHeader(2, 2))
      expect(mkdir).toHaveBeenCalledTimes(1)
      await (await store.prepareWrite(hash, 1))!.encoded(frameHeader(2, 2))
      expect(mkdir).toHaveBeenCalledTimes(1)
      expect(rm).not.toHaveBeenCalled()
      // A directory removed since (collection, a cold start) is made again.
      await fs.rm(path.join(root, 'Cache', 'raster', hash), { recursive: true })
      await (await store.prepareWrite(hash, 2))!.encoded(frameHeader(2, 2))
      expect(mkdir).toHaveBeenCalledTimes(2)
    } finally { mkdir.mockRestore(); rm.mockRestore() }
    expect(await fs.readdir(path.join(root, 'Cache', 'raster', hash))).toEqual(['2.wfrm'])
  })

  it('removes the temporary file when the frame cannot replace its destination', async () => {
    const { root, store } = await fixture()
    await (await store.prepareWrite(hash, 0))!.encoded(frameHeader(2, 2))
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('not a directory'), { code: 'ENOTDIR' }))
    try {
      await expect((await store.prepareWrite(hash, 1))!.encoded(frameHeader(2, 2))).rejects.toMatchObject({ code: 'ENOTDIR' })
    } finally { rename.mockRestore() }
    expect(await fs.readdir(path.join(root, 'Cache', 'raster', hash))).toEqual(['0.wfrm'])
  })

  it('answers no workspace as a miss that leaves coverage alone', async () => {
    const { changed, gpu } = await fixture()
    const store = new MotifFrameStore(async () => null, changed)
    expect(await store.readTexture(hash, 0, 1, on(gpu))).toBeNull()
    expect(gpu).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
  })

  it('binds a native write to the workspace at admission and uses the same reader', async () => {
    const { root } = await fixture()
    let workspace: string | null = root
    const store = new MotifFrameStore(async () => workspace)
    const writer = await store.prepareWrite(hash, 2)
    workspace = null
    await writer!.encoded(Buffer.from('native frame'))
    expect(await fs.readFile(path.join(root, 'Cache', 'raster', hash, '2.wfrm'), 'utf8')).toBe('native frame')
    expect(await fs.readdir(path.join(root, 'Cache', 'raster', hash))).toEqual(['2.wfrm'])
  })

  it('ignores old PNGs so the baker regenerates missing frames without migration', async () => {
    const { root, store, gpu } = await fixture()
    const dir = path.join(root, 'Cache', 'raster', hash)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, '0.png'), Buffer.from('old PNG'))
    expect(await store.has(hash, 0)).toBe(false)
    expect(await store.readTexture(hash, 0, 1, on(gpu))).toBeNull()
    expect(gpu).not.toHaveBeenCalled()
    await (await store.prepareWrite(hash, 0))!.encoded(frameHeader(2, 2))
    expect(await store.has(hash, 0)).toBe(true)
  })

  it('rejects traversal, negative and fractional frame addresses before accessing a workspace', async () => {
    const { gpu } = await fixture()
    const workspace = vi.fn(async () => null)
    const store = new MotifFrameStore(workspace)
    for (const [key, frame] of [['../outside', 0], [hash, -1], [hash, 0.5]] as const) {
      await expect(store.readTexture(key, frame, 1, on(gpu))).rejects.toThrow('Invalid Motif cache address')
    }
    for (const div of [0, 3, 8, 1.5, '2']) {
      await expect(store.readTexture(hash, 0, div as 1, on(gpu))).rejects.toThrow('Invalid Motif read divisor')
    }
    expect(workspace).not.toHaveBeenCalled()
    expect(gpu).not.toHaveBeenCalled()
    expect(await store.readTexture(hash, 0, 1, on(gpu))).toBeNull()
  })

  it('inventories canonical frames by stat alone while rejecting header-only files and temporary files', async () => {
    const { root, store } = await fixture()
    const bytes = frameHeader(2, 2)
    await (await store.prepareWrite(hash, 2))!.encoded(bytes)
    const dir = path.join(root, 'Cache', 'raster', hash)
    await fs.writeFile(path.join(dir, '3.wfrm'), bytes.subarray(0, 16))
    for (const name of ['02.wfrm', '-1.wfrm', '6.tmp', '7.png', '9007199254740993.wfrm']) await fs.writeFile(path.join(dir, name), bytes)
    await fs.mkdir(path.join(dir, '8.wfrm'))
    // Opening each file costs ~6 ms cold under on-access scanning.
    const open = vi.spyOn(fs, 'open')
    try {
      expect(await store.inventory(hash)).toEqual([{ frame: 2, bytes: 68 }])
      expect(open).not.toHaveBeenCalled()
    } finally { open.mockRestore() }
  })

  it('leaves invalid headers to the reader, whose miss removes the inventoried frame', async () => {
    const { store, changed, gpu } = await fixture()
    await (await store.prepareWrite(hash, 4))!.encoded(frameHeader(9000, 2))
    expect(await store.inventory(hash)).toEqual([{ frame: 4, bytes: 68 }])
    expect(await store.readTexture(hash, 4, 1, on(gpu))).toBeNull()
    expect(changed).toHaveBeenLastCalledWith(hash, 4, false)
  })

  it('takes a reader utility miss as a failed read: the frame leaves coverage, nothing else', async () => {
    const { root } = await fixture()
    const changed = vi.fn()
    const admit = vi.fn()
    const store = new MotifFrameStore(async () => root, changed, admit)
    store.reportMiss(hash, 4)
    expect(changed.mock.calls).toEqual([[hash, 4, false]])
    expect(admit).not.toHaveBeenCalled()
  })

  it('keeps other inventory entries when one frame disappears during enumeration', async () => {
    const { store } = await fixture()
    const bytes = frameHeader(2, 2)
    for (const frame of [0, 1]) await (await store.prepareWrite(hash, frame))!.encoded(bytes)
    const original = fs.lstat.bind(fs)
    const spy = vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
      if (String(args[0]).endsWith('0.wfrm')) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
      return original(...args)
    })
    try { expect(await store.inventory(hash)).toEqual([{ frame: 1, bytes: 68 }]) }
    finally { spy.mockRestore() }
  })

  it('collects only orphan hash directories and rechecks session validity before mutation', async () => {
    const { root, store } = await fixture()
    const orphan = 'b'.repeat(32)
    await (await store.prepareWrite(hash, 0))!.encoded(Buffer.from('live'))
    await (await store.prepareWrite(orphan, 0))!.encoded(Buffer.from('orphan'))
    const raster = path.join(root, 'Cache', 'raster')
    const legacy = path.join(raster, 'deadbeef')
    await fs.mkdir(legacy)
    await fs.writeFile(path.join(legacy, '0.png'), Buffer.from('legacy orphan'))
    await fs.mkdir(path.join(raster, 'unrelated'))
    await store.collect(new Set([hash]), () => false)
    expect(await store.has(orphan, 0)).toBe(true)
    expect(await fs.readdir(legacy)).toEqual(['0.png'])
    await store.collect(new Set([hash]), () => true)
    expect(await store.has(hash, 0)).toBe(true)
    expect(await store.has(orphan, 0)).toBe(false)
    expect(await fs.readdir(raster)).toEqual([hash, 'unrelated'])
  })

  it('notifies exact successful writes and corrupt-read misses', async () => {
    const { store, changed, gpu } = await fixture()
    await (await store.prepareWrite(hash, 7))!.encoded(frameHeader(2, 2))
    expect(changed).toHaveBeenLastCalledWith(hash, 7, true, 68)
    gpu.mockRejectedValueOnce(new MotifError('miss', 'Restored data doesn\'t match checksum'))
    expect(await store.readTexture(hash, 7, 1, on(gpu))).toBeNull()
    expect(changed).toHaveBeenLastCalledWith(hash, 7, false)
  })

  it('checks encoded size before writing and keeps the queue usable after refusal', async () => {
    const { root } = await fixture()
    const admit = vi.fn().mockImplementationOnce(() => { throw new MotifError('disk', 'full') })
    const changed = vi.fn()
    const store = new MotifFrameStore(async () => root, changed, admit)
    await expect((await store.prepareWrite(hash, 0))!.encoded(Buffer.from('native'))).rejects.toMatchObject({ code: 'disk' })
    expect(changed).not.toHaveBeenCalled()
    expect(await store.has(hash, 0)).toBe(false)
    await (await store.prepareWrite(hash, 1))!.encoded(frameHeader(2, 2))
    expect(admit).toHaveBeenNthCalledWith(1, hash, 0, 6)
    expect(admit).toHaveBeenNthCalledWith(2, hash, 1, 68)
    expect(await store.has(hash, 1)).toBe(true)
  })

  it('reports a write in flight until it ends, whether or not it succeeded', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'motif-store-test-'))
    roots.push(root)
    const events: number[] = []
    let refuse = false
    const store = new MotifFrameStore(async () => root, () => {}, () => {
      if (refuse) throw new MotifError('disk', 'full')
    }, (_hash, delta) => events.push(delta))
    await (await store.prepareWrite(hash, 0))!.encoded(frameHeader(2, 2))
    refuse = true
    await expect((await store.prepareWrite(hash, 1))!.encoded(frameHeader(2, 2))).rejects.toMatchObject({ code: 'disk' })
    expect(events).toEqual([1, -1, 1, -1])
    expect(store.hasRoom(hash, 1)).toBe(false)
    refuse = false
    expect(store.hasRoom(hash, 1)).toBe(true)
  })
})
