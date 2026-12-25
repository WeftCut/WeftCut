import { onTestFinished, vi } from 'vitest'
import { hashCacheKey } from '../../../../shared/motifs/cacheKey'
import { MotifBakeWorkspace, type BakeWorkspaceDeps } from '../../../motif/bakeWorkspace'
import type { MotifCaptureService } from '../../../motif/captureService'
import { tempDir } from '../../../testing/tempDir'

export function bakeStore(...keys: string[]) {
  const root = tempDir('stored-')
  const generation = 1
  const session = vi.fn<BakeWorkspaceDeps['session']>(() => ({ root, generation }))
  const capture = { persist: vi.fn() }
  const workspace = new MotifBakeWorkspace({
    session, capture: capture as unknown as MotifCaptureService,
    pause: () => undefined, diskBytes: () => Infinity, retain() {}, publish() {}, framesInFlight: 1,
  })
  onTestFinished(() => workspace.dispose())
  const store = workspace.store()
  const live = keys.map(cacheKey => ({ cacheKey, hash: hashCacheKey(cacheKey) }))
  const discover = () => workspace.reconcile({ live, generation, contents: [], collect: false })
  async function write(key: string, frame: number, encoded: Uint8Array = Buffer.alloc(20)) {
    const writer = await store.prepareWrite(hashCacheKey(key), frame)
    await writer!.encoded(encoded)
  }
  return { root, session, workspace, store, discover, write, capture, motifStore: () => workspace.playbackStore() }
}
