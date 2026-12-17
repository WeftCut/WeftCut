import { afterEach, expect, it, vi } from 'vitest'
import type { NativeViewer } from '../shared/nativeViewer'
import type { SlotReader } from './slotReader'
import { connectNativeViewer } from './nativeViewer'

const bridge = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn<(_name: string, value: NativeViewer) => void>(),
  invoke: vi.fn(), on: vi.fn(), send: vi.fn(), complete: vi.fn(),
}))
vi.mock('electron', () => ({ contextBridge: bridge, ipcRenderer: bridge }))
vi.mock('./motifReadBarrier', () => ({
  MotifReadBarrier: class { complete = bridge.complete },
}))

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

it('grants another write only after copy completion and discards a read across teardown', async () => {
  const postMessage = vi.fn()
  vi.stubGlobal('window', { postMessage })
  vi.stubGlobal('crypto', { randomUUID: () => 'viewer' })
  const bitmap = { close: vi.fn() }
  const reader = { read: vi.fn(async () => ({ bitmap })), drop: vi.fn() }
  const proofs: (() => void)[] = []
  bridge.complete.mockImplementation(() => new Promise(resolve => proofs.push(() => resolve(bitmap))))
  bridge.invoke.mockResolvedValueOnce('viewer').mockResolvedValue(0)
  connectNativeViewer(reader as unknown as SlotReader)
  const api = bridge.exposeInMainWorld.mock.lastCall![1]
  const key = api.open('project', 'root')
  await Promise.resolve()
  const request = () => api.observe(key, { epoch: 1, audibleUs: 0, observedUs: 1, leadUs: 1 })
  request()
  await vi.waitFor(() => expect(proofs).toHaveLength(1))
  request()
  expect(bridge.invoke).toHaveBeenCalledTimes(2)
  expect(postMessage).not.toHaveBeenCalled()
  proofs[0]!()
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce())
  request()
  await vi.waitFor(() => expect(proofs).toHaveLength(2))
  api.close(key)
  proofs[1]!()
  await vi.waitFor(() => expect(bitmap.close).toHaveBeenCalledOnce())
  expect(reader.drop).toHaveBeenCalledWith(key)
  expect(postMessage.mock.calls.filter(([msg]) => msg.bitmap)).toHaveLength(1)
})
