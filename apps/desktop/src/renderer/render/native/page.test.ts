import { expect, test, vi } from 'vitest'
import { viewerIpc, type BitmapDelivery, type ClockBridge, type Control, type Open } from '../../../shared/nativeViewer'
import { useCompositionAnchorStore } from '../../state/compositionAnchorStore'
import { useProjectStore } from '../../state/projectStore'
import { compositionFixture, ROOT_ID, summaryFixture } from '../../testing/summaryFixture'
import type { PreviewAudioEngine } from '../audio/PreviewAudioEngine'
import { current, observe } from './page'

test('a seek rejects arrivals before its tick and a nested preview clears the hold even during preparation', async () => {
  const project = useProjectStore.getState()
  const anchors = useCompositionAnchorStore.getState()
  const group = compositionFixture({ id: 'nested' })
  useProjectStore.setState({ summary: summaryFixture({ groups: [group] }) })
  const open: Open = { kind: 'open', view: '1', revision: '1', firstEpoch: '1', root: ROOT_ID,
    cadenceMs: 10, viewer: { capacity: 3, summaryMs: 500 } }
  let control!: (message: Control) => void
  let connected!: () => void
  const ready = new Promise<void>(resolve => { connected = resolve })
  const bridge: ClockBridge = {
    connect(listener) { control = listener; control(open); connected() },
    observe: vi.fn(), summary: vi.fn(),
  }
  const addEventListener = vi.fn()
  vi.stubGlobal('window', { __weftcutClock: bridge, addEventListener, removeEventListener: vi.fn() })
  let seek!: () => void
  let state!: (next: { requestedPlaying: boolean }) => void
  const audio = {
    onSeek(cb: () => void) { seek = cb; return vi.fn() },
    onStateChange(cb: typeof state) { state = cb; return vi.fn() },
    presentationUs: () => 0, isPlaying: () => false, isPlayRequested: () => false,
  } as unknown as PreviewAudioEngine
  const page = observe(audio, () => true)
  try {
    await ready
    const port = { postMessage: vi.fn(), onmessage: vi.fn() }
    addEventListener.mock.calls[0]![1]({ source: window, data: viewerIpc.port, ports: [port] })
    function arrive(positionUs: string, epoch = open.firstEpoch) {
      const close = vi.fn()
      const data: BitmapDelivery = {
        picture: { id: positionUs, positionUs, view: open.view, revision: open.revision, epoch,
          transport: 'planes', width: 1, height: 1 },
        bitmap: { close } as unknown as ImageBitmap,
      }
      port.onmessage({ data })
      return close
    }
    page.tick(0)
    const held = arrive('0')
    expect(page.tick(0)?.outcome).toBe('exact')
    seek()
    expect(arrive('10')).toHaveBeenCalledOnce()
    expect(held).not.toHaveBeenCalled()
    expect(page.tick(10)?.outcome).toBe('hold')
    state({ requestedPlaying: true })
    expect(arrive('20', current()!.tick.epoch)).toHaveBeenCalledOnce()
    control({ kind: 'preparing' })
    useCompositionAnchorStore.setState({ previewTargetId: group.id })
    page.tick(10)
    expect(held).toHaveBeenCalledOnce()
    expect(current()).toBeUndefined()
  } finally {
    page.dispose()
    useCompositionAnchorStore.setState(anchors)
    useProjectStore.setState(project)
  }
})
