import { afterEach, expect, it, vi } from 'vitest'
import type { NativeViewer } from '../shared/nativeViewer'
import type { SlotReader } from './slotReader'
import { connectNativeViewer } from './nativeViewer'

const bridge = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn<(_name: string, value: NativeViewer) => void>(),
  on: vi.fn(), send: vi.fn(), complete: vi.fn(),
}))
vi.mock('electron', () => ({ contextBridge: bridge, ipcRenderer: bridge }))
vi.mock('./motifReadBarrier', () => ({
  MotifReadBarrier: class { complete = bridge.complete },
}))

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

it('grants another write only after copy completion and discards a read across revision replacement', async () => {
  const postMessage = vi.fn()
  vi.stubGlobal('window', { postMessage })
  vi.stubGlobal('crypto', { randomUUID: () => 'viewer' })
  const bitmap = { close: vi.fn() }
  const reader = { read: vi.fn(async () => ({ bitmap })), drop: vi.fn() }
  const proofs: (() => void)[] = []
  bridge.complete.mockImplementation(() => new Promise(resolve => proofs.push(() => resolve(bitmap))))
  connectNativeViewer(reader as unknown as SlotReader)
  const api = bridge.exposeInMainWorld.mock.lastCall![1]
  const key = api.open('project', 'root')
  const deliver = (name: string, ...args: unknown[]) =>
    bridge.on.mock.calls.find(([channel]) => channel === 'nativeVideo:' + name)![1]({}, ...args)
  deliver('revision', key, 1)
  deliver('ready', key, 1)
  const first = deliver('picture', key, 'tag', 1, { ticket: 1, epoch: 1, positionUs: 0 })
  await vi.waitFor(() => expect(proofs).toHaveLength(1))
  api.observe(key, { epoch: 1, audibleUs: 0, playing: true, leadUs: 1 })
  expect(bridge.send).not.toHaveBeenCalledWith('nativeVideo:release', key, 1)
  proofs[0]!()
  await first
  expect(bridge.send).toHaveBeenCalledWith('nativeVideo:release', key, 1)
  const next = deliver('picture', key, 'tag', 1, { ticket: 2, epoch: 1, positionUs: 0 })
  await vi.waitFor(() => expect(proofs).toHaveLength(2))
  deliver('revision', key, 2)
  proofs[1]!()
  await next
  expect(bridge.send).toHaveBeenCalledWith('nativeVideo:release', key, 2)
  expect(bitmap.close).toHaveBeenCalledOnce()
  api.close(key)
  deliver('drop', 'tag')
  expect(reader.drop).toHaveBeenCalledWith('tag')
  expect(postMessage.mock.calls.filter(([msg]) => msg.bitmap)).toHaveLength(1)
})
