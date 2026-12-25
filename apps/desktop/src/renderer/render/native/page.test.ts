import { Container, type Application } from 'pixi.js'
import { expect, test, vi } from 'vitest'
import { viewerIpc, type BitmapDelivery, type ClockBridge, type Control, type Open } from '../../../shared/nativeViewer'
import { useCompositionAnchorStore } from '../../state/compositionAnchorStore'
import { useProjectStore } from '../../state/projectStore'
import { compositionFixture, ROOT_ID, summaryFixture } from '../../testing/summaryFixture'
import type { PreviewAudioEngine } from '../audio/PreviewAudioEngine'
import type { Compositor } from '../Compositor'
import { current, observe, snapshot } from './page'

function panel() {
  const app = { stage: new Container(), screen: { width: 1, height: 1 }, renderer: { resolution: 1, render: vi.fn() } } as unknown as Application
  return {
    app, stage: app.stage.addChild(new Container()), setSuspended: vi.fn(),
    setAnchorTime: vi.fn(), compositeFrame: vi.fn(),
    presentationSnapshot: () => ({ ownerCompositeCount: 0 }),
  } as unknown as Compositor
}

test('the page wires its live panel to selections, seek epochs, edit preparation and the borrowed monitor', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(readonly width: number, readonly height: number) {}
    getContext() { return { drawImage: vi.fn() } }
  })
  const project = useProjectStore.getState()
  const anchors = useCompositionAnchorStore.getState()
  const group = compositionFixture({ id: 'nested' })
  useProjectStore.setState({ summary: summaryFixture({ groups: [group] }) })
  const open: Open = { kind: 'open', view: '1', revision: '1', firstEpoch: '1', root: ROOT_ID,
    cadenceMs: 10, viewer: { capacity: 3, summaryMs: 500, limits: { firstMs: 50, stallMs: 10, lagUs: 100, lagWindowMs: 20 } } }
  let control!: (message: Control) => void
  let connected!: () => void
  const ready = new Promise<void>(resolve => { connected = resolve })
  const bridge: ClockBridge = {
    connect(listener) { control = listener; control(open); connected() },
    observe: vi.fn(), summary: vi.fn(), yielded: vi.fn(), availability: vi.fn(),
  }
  const addEventListener = vi.fn()
  vi.stubGlobal('window', { __weftcutClock: bridge, addEventListener, removeEventListener: vi.fn() })
  let seek!: () => void
  let state!: (next: { requestedPlaying: boolean }) => void
  let audible: number | null = 0
  let playing = false
  const audio = {
    onSeek(cb: () => void) { seek = cb; return vi.fn() },
    onStateChange(cb: typeof state) { state = cb; return vi.fn() },
    positionUs: () => 0, presentationUs: () => audible, isPlaying: () => false, isPlayRequested: () => playing,
  } as unknown as PreviewAudioEngine
  const abandoned = panel()
  observe(audio, () => true, abandoned).dispose()
  await ready
  await Promise.resolve()
  expect(abandoned.viewer).toBeUndefined()
  const compositor = panel()
  const page = observe(audio, () => true, compositor)
  try {
    await Promise.resolve()
    expect(compositor.viewer).toBeDefined()
    expect(snapshot()?.reason).toBe('waiting')
    const port = { postMessage: vi.fn(), onmessage: vi.fn() }
    addEventListener.mock.calls[0]![1]({ source: window, data: viewerIpc.port, ports: [port] })
    function arrive(positionUs: string, epoch = open.firstEpoch) {
      const close = vi.fn()
      const data: BitmapDelivery = {
        picture: { id: positionUs, positionUs, view: open.view, revision: open.revision, epoch,
          delivery: 'bytes', width: 1, height: 1 },
        bitmap: { width: 1, height: 1, close } as unknown as ImageBitmap,
      }
      port.onmessage({ data })
      return close
    }
    page.tick(0)
    const held = arrive('0')
    expect(page.tick(0)?.outcome).toBe('exact')
    expect(snapshot()).toMatchObject({ owner: 'engine', picture: { id: '0' }, tick: { outcome: 'exact' } })
    expect(compositor.setSuspended).toHaveBeenCalledWith(true)
    seek()
    expect(arrive('10')).toHaveBeenCalledOnce()
    expect(held).not.toHaveBeenCalled()
    expect(page.tick(10)?.outcome).toBe('hold')
    const limit = open.viewer!.limits.firstMs
    vi.advanceTimersByTime(limit)
    seek()
    vi.advanceTimersByTime(1)
    page.tick(20)
    expect(snapshot()).toMatchObject({ owner: 'engine', tick: { outcome: 'hold' } })
    playing = true
    state({ requestedPlaying: true })
    expect(arrive('20', current()!.tick.epoch)).toHaveBeenCalledOnce()
    const next = { ...open, revision: '2', firstEpoch: '10' }
    control({ kind: 'preparing', scope: { view: next.view, revision: next.revision } })
    page.tick(20)
    vi.advanceTimersByTime(limit + 1)
    control(next)
    page.tick(20)
    expect(snapshot()).toMatchObject({ owner: 'pixi', reason: 'first', tick: { epoch: next.firstEpoch } })
    audible = null
    seek()
    expect(snapshot()?.reason).toBe('monitor')
    audible = 0
    seek()
    expect(snapshot()?.reason).toBe('first')
    expect(vi.mocked(bridge.availability!).mock.calls).toEqual([
      [{ view: '1', revision: '2', reason: 'first' }], ['monitor'], ['available'],
    ])
    control({ kind: 'preparing' })
    useCompositionAnchorStore.setState({ previewTargetId: group.id })
    page.tick(10)
    expect(held).toHaveBeenCalledOnce()
    expect(current()).toBeUndefined()
    expect(snapshot()?.tick).toBeNull()
    useCompositionAnchorStore.setState(anchors)
    control({ kind: 'clear', reason: 'denied' })
    expect(snapshot()?.reason).toBe('denied')
    const scope = { view: '2', revision: '1' }
    control({ ...open, ...scope })
    control({ kind: 'clear', reason: 'denied', makeRoom: { ...scope, firstMs: limit } })
    page.tick(20)
    expect(bridge.yielded).not.toHaveBeenCalled()
    playing = false
    state({ requestedPlaying: false })
    expect(snapshot()?.owner).toBe('yielded')
    expect(bridge.yielded).toHaveBeenCalledWith(scope)
    playing = true
    state({ requestedPlaying: true })
    expect(snapshot()?.owner).toBe('yielded')
  } finally {
    page.dispose()
    useCompositionAnchorStore.setState(anchors)
    useProjectStore.setState(project)
    vi.useRealTimers()
  }
  expect(compositor.viewer).toBeUndefined()
  expect(snapshot()).toBeNull()
})

function preload() {
  return vi.importActual<{
    installViewer(args: string[], ipc: object, bridge: object, slots: () => void): void
  }>('../../../preload/nativeViewer')
}

test('only a live viewer preload sends page edges, including both edges in one turn', async () => {
  const { installViewer } = await preload()
  for (const arg of [viewerIpc.clockArgument, viewerIpc.argument]) {
    const send = vi.fn()
    const addEventListener = vi.fn()
    vi.stubGlobal('window', { addEventListener })
    let bridge!: ClockBridge
    installViewer([arg], { on: vi.fn(), send }, {
      exposeInMainWorld(_key: string, api: ClockBridge) { bridge = api },
    }, vi.fn())
    if (arg === viewerIpc.clockArgument) {
      expect(bridge.availability).toBeUndefined()
      continue
    }
    const scope = { view: '1', revision: '1' }
    const slow = { ...scope, reason: 'first' } as const
    bridge.availability!('hidden')
    bridge.availability!('available')
    bridge.availability!(slow)
    expect(addEventListener).toHaveBeenCalledWith('pagehide', expect.any(Function))
    addEventListener.mock.calls[0]![1]()
    bridge.availability!('export')
    bridge.yielded!(scope)
    expect(send.mock.calls).toEqual(['hidden', 'available', slow].map(value => [viewerIpc.availability, value]))
  }
})

test('preload routes Motif requests by kind even when a control also carries an id', async () => {
  const { installViewer } = await preload()
  const on = vi.fn()
  const exposeInMainWorld = vi.fn()
  vi.stubGlobal('window', { addEventListener: vi.fn() })
  installViewer([viewerIpc.argument], { on, send: vi.fn(), invoke: vi.fn() }, { exposeInMainWorld }, vi.fn())
  const bridge: ClockBridge = exposeInMainWorld.mock.calls[0]![1]
  const deliver = on.mock.calls[0]![1]
  const request = { kind: 'motifs', id: '1', layers: [] }
  deliver({}, request)
  deliver({}, { kind: 'clear', id: '2' })
  const receive = vi.fn()
  bridge.text!(receive)
  deliver({}, { kind: 'preparing', id: '3' })
  expect(receive).toHaveBeenCalledExactlyOnceWith(request)
})
