import { Container, type Application } from 'pixi.js'
import { expect, test, vi } from 'vitest'
import { pictureLimit, viewerIpc, type ClockBridge, type PictureIdentity } from '../../../shared/nativeViewer'
import { useProjectStore } from '../../state/projectStore'
import { ROOT_ID, summaryFixture } from '../../testing/summaryFixture'
import type { Compositor } from '../Compositor'
import type { PreviewAudioEngine } from '../audio/PreviewAudioEngine'
import { UnbindingImageSource } from '../unbindOnDestroy'
import { observe, pictureStages, snapshot } from './page'
import { createPageStages } from './stages'

function picture(id: number): PictureIdentity {
  return { view: '1', revision: '2', epoch: '3', id: String(id), positionUs: String(id),
    transport: 'shared-d3d11', width: 1, height: 1 }
}

test('wrap keeps the newest pictures in order and a reused slot forgets the old render and identity', () => {
  vi.useFakeTimers()
  const stages = createPageStages()
  const old = picture(0)
  stages.arrive(old)
  Object.assign(stages.pending(old)!, { tick: 1, drawing: 2, drawn: 3, updated: 4, rendering: 5, rendered: 6 })
  const extra = 3
  for (let id = 1; id < pictureLimit + extra; id++) stages.arrive(picture(id))
  const { rows, overwritten } = stages.snapshot()
  expect(overwritten).toBe(extra)
  expect(rows.map(r => r.picture?.id)).toEqual(Array.from({ length: pictureLimit }, (_, i) => String(i + extra)))
  expect(stages.pending(old)).toBeUndefined()
  const replacement = rows[pictureLimit - extra]!
  expect(stages.pending(replacement.picture!)).toBe(replacement)
  for (const key of ['tick', 'drawing', 'drawn', 'updated', 'rendering', 'rendered'] as const) {
    expect(replacement[key]).toBeUndefined()
  }
})

test('the page keeps out-of-order arrivals, charging only the first successful submission to each selection', async () => {
  vi.stubEnv('VITE_WEFTCUT_E2E', '1')
  vi.useFakeTimers()
  const advance = (ms: number) => vi.advanceTimersByTime(ms)
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(readonly width: number, readonly height: number) {}
    getContext() { return { drawImage: () => advance(2) } }
  })
  vi.spyOn(UnbindingImageSource.prototype, 'update').mockImplementation(() => advance(3))
  const render = vi.fn(() => advance(5))
  const app = { stage: new Container(), render } as unknown as Application
  const compositor = {
    app, stage: app.stage.addChild(new Container()), setSuspended: vi.fn(),
    presentationSnapshot: () => ({ ownerCompositeCount: 0 }),
  } as unknown as Compositor
  const audio = {
    onSeek: () => vi.fn(), onStateChange: () => vi.fn(), positionUs: () => 0,
    presentationUs: () => 0, isPlaying: () => true, isPlayRequested: () => true,
  } as unknown as PreviewAudioEngine
  const prior = useProjectStore.getState()
  useProjectStore.setState({ summary: summaryFixture() })
  let connected!: () => void
  const ready = new Promise<void>(resolve => { connected = resolve })
  const bridge: ClockBridge = {
    connect(listener) {
      listener({ kind: 'open', view: '1', revision: '2', firstEpoch: '3', root: ROOT_ID, cadenceMs: 10,
        viewer: { capacity: 4, summaryMs: 500, limits: { firstMs: 100, stallMs: 100, lagUs: 100, lagWindowMs: 100 } } })
      connected()
    },
    observe: vi.fn(), summary: vi.fn(), availability: vi.fn(),
    preloadStages: vi.fn(() => ({ rows: [], overwritten: 1 })),
  }
  const addEventListener = vi.fn()
  vi.stubGlobal('window', { __weftcutClock: bridge, addEventListener, removeEventListener: vi.fn() })
  const page = observe(audio, () => true, compositor)
  try {
    await ready
    await Promise.resolve()
    page.tick(0)
    const port = { onmessage: vi.fn(), postMessage: vi.fn() }
    addEventListener.mock.calls[0]![1]({ source: window, data: viewerIpc.port, ports: [port] })
    const origin = performance.timeOrigin + performance.now()
    for (const id of [3, 1, 2]) {
      port.onmessage({ data: { picture: picture(id), bitmap: { width: 1, height: 1, close: vi.fn() } } })
      advance(1)
    }
    expect(port.postMessage.mock.calls).toStrictEqual([['3'], ['1'], ['2']])
    page.tick(2)
    advance(4)
    app.render()
    expect(snapshot()?.submitted).toStrictEqual(picture(2))
    page.tick(3)
    advance(6)
    app.render()
    page.tick(3)
    app.render()
    expect(bridge.preloadStages).not.toHaveBeenCalled()
    const { preload, page: { rows } } = pictureStages()!
    expect(preload).toEqual({ rows: [], overwritten: 1 })
    expect(rows).toEqual([
      { picture: picture(3), arrived: origin, tick: origin + 14, drawing: origin + 14, drawn: origin + 16,
        updated: origin + 19, rendering: origin + 25, rendered: origin + 30 },
      { picture: picture(1), arrived: origin + 1 },
      { picture: picture(2), arrived: origin + 2, tick: origin + 3, drawing: origin + 3, drawn: origin + 5,
        updated: origin + 5, rendering: origin + 9, rendered: origin + 14 },
    ])
    port.onmessage({ data: { picture: picture(4), bitmap: { width: 1, height: 1, close: vi.fn() } } })
    page.tick(4)
    render.mockImplementationOnce(() => { throw Error('failed') })
    expect(() => app.render()).toThrow('failed')
    expect(pictureStages()!.page.rows.at(-1)!.rendered).toBeUndefined()
  } finally {
    page.dispose()
    useProjectStore.setState(prior)
  }
})

test('the E2E viewer hook exposes the ring reader without sampling at installation', async () => {
  const { installBootstrapHook } = await import('../../testhook/e2eHook')
  const preloadStages = vi.fn()
  const hook: Partial<import('../../testhook/e2eHook').E2EHook> = {}
  vi.stubGlobal('window', { __weftcutClock: { summary: vi.fn(), preloadStages }, __weftcutTest: hook })
  installBootstrapHook(vi.fn(), vi.fn())
  await vi.dynamicImportSettled()
  expect(hook.nativeVideoStages).toBe(pictureStages)
  expect(preloadStages).not.toHaveBeenCalled()
})
