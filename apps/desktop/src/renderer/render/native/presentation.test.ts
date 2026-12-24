import { Container, RenderTexture, Sprite, Texture, type Application } from 'pixi.js'
import { beforeEach, expect, test, vi } from 'vitest'
import type { Open, PictureIdentity, Tick } from '../../../shared/nativeViewer'
import { Compositor } from '../Compositor'
import { CompositionNode } from '../CompositionNode'
import { installTimedPresent, previewRenderFailures } from '../previewPresentation'
import { UnbindingImageSource } from '../unbindOnDestroy'
import { useAppSettingsStore } from '../../settings/appSettingsStore'
import { useCompositionAnchorStore } from '../../state/compositionAnchorStore'
import { beginCrop, endCrop } from '../../state/cropEditingStore'
import { usePathEditingStore } from '../../state/pathEditingStore'
import { useProjectStore } from '../../state/projectStore'
import { compositionFixture, summaryFixture } from '../../testing/summaryFixture'
import { setColorOverride } from '../colorOverrides'
import { setEffectDisabled, setTransientOverrides, clearTransientOverrides } from '../effects/effectOverrides'
import { useExportPreviewSuspension } from '../exportPreviewSuspension'
import { clearTransformOverride, setTransformOverride } from '../transformOverrides'
import { pageCondition, type Inputs } from './ownership'
import { createPresentation, stores } from './presentation'
import { createSelection } from './selection'
import { createPageStages, type PageStages } from './stages'

const limits = { firstMs: 50, stallMs: 10, lagUs: 100, lagWindowMs: 20 }
const opening = { kind: 'open', root: 'root', view: '1', revision: '1', firstEpoch: '1', cadenceMs: 1,
  viewer: { capacity: 3, summaryMs: 100, limits } } satisfies Open
const normal: Inputs = { visible: true, exporting: false, root: true, transform: false, effect: false,
  color: false, crop: false, path: false, monitor: false, settings: { decode_engine: 'auto' } }

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'info').mockImplementation(() => {})
})

function fixture(initial: Open = opening, stages?: PageStages) {
  let fail = false
  const canvases: { pixel: string, width: number, height: number }[] = []
  const draws: string[] = []
  vi.stubGlobal('OffscreenCanvas', class {
    pixel = ''
    globalCompositeOperation = 'source-over'
    constructor(readonly width: number, readonly height: number) { canvases.push(this) }
    getContext() { return this }
    drawImage(bitmap: { id: string }) {
      if (fail) { fail = false; throw Error('draw') }
      draws.push(bitmap.id)
      this.pixel = this.globalCompositeOperation === 'copy' ? bitmap.id : this.pixel + bitmap.id
    }
  })
  const destroy = vi.spyOn(Texture.prototype, 'destroy')
  const release = vi.spyOn(UnbindingImageSource.prototype, 'destroy')
  const sprites = vi.spyOn(Sprite.prototype, 'destroy')
  const stage = new Container()
  const background = stage.addChild(new Container())
  const output = stage.addChild(new Container())
  const overlay = stage.addChild(new Container())
  const pixi = output.addChild(new Container())
  const composition = { width: 8, height: 4 }
  let inputs = normal
  let bound = true
  let ready = true
  let suspended = false
  let sessions = true
  let composites = 0
  let time = 0
  let playhead = 0
  let epoch = 0
  let revision = 0
  let serial = 0
  let view = 1
  const listeners = new Set<() => void>()
  const read = vi.fn(() => inputs)
  let submit!: () => void
  let playing = false
  const frozen = new Map<RenderTexture, string>()
  let renderFailed = false
  const render = vi.fn(({ container, target }: { container: Container, target: RenderTexture }) => {
    frozen.set(target, container === output && !suspended ? rendered() : 'empty')
  })
  const app = { stage, screen: { width: 8, height: 4 }, renderer: { resolution: 0.5, render }, ticker: { remove() {}, add(fn: () => void) { submit = fn } }, render: vi.fn() } as unknown as Application
  const original = app.render
  installTimedPresent(app)
  const compositor = {
    app, stage: output,
    presentationSnapshot: () => ({ ownerCompositeCount: composites }),
    setSuspended(value: boolean) {
      suspended = value
      if (value) { output.removeChildren(); sessions = false }
    },
    setAnchorTime() {},
    captureReady: () => bound,
    compositeFrame(us: number) {
      if (suspended) return
      composites++
      if (!inputs.visible) return
      sessions = true
      compositor.viewer?.beforeVisual()
      if (ready) {
        output.removeChildren()
        output.addChild(pixi)
        time = compositor.viewer?.captureUs ?? us
      }
      compositor.viewer?.afterVisual(time)
    },
  } as unknown as Compositor
  const report = vi.fn((_scope: { view: string, revision: string }) => ({ sessions, suspended, pixel: rendered() }))
  const availability = vi.fn()
  const screen = createPresentation(report, availability, stages)
  function clear() {
    queue.clear()
    screen.control({ kind: 'clear', reason: 'parked' })
  }
  const detach = screen.attach(app, compositor, {
    read,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  }, () => playhead, () => playing)
  const queue = createSelection<ImageBitmap>(opening.viewer.capacity, () => {})
  const closes: ReturnType<typeof vi.fn>[] = []
  const scope = () => ({ view: String(view), revision: String(revision), epoch: String(epoch) })
  function begin() {
    epoch++
    screen.begin()
    queue.begin(scope())
  }
  function edit(newView = false) {
    if (newView) view++
    else revision++
    screen.control({ ...initial, ...scope() })
    begin()
  }
  function deny() {
    queue.clear()
    screen.control({ kind: 'clear', reason: 'denied', makeRoom: {
      view: String(view), revision: String(revision), firstMs: limits.firstMs,
    } })
  }
  function retry() {
    screen.control({ kind: 'preparing', scope: scope() })
    screen.control({ ...opening, ...scope() })
    begin()
  }
  function transport(requested: boolean) {
    playing = requested
    compositor.viewer?.refresh()
  }
  function arrive(position: number, width = 4, height = 2) {
    const picture: PictureIdentity = { ...scope(), id: String(++serial), positionUs: String(position),
      delivery: 'bytes', width, height }
    const close = vi.fn()
    closes.push(close)
    stages?.arrive(picture)
    queue.arrive(picture, { id: picture.id, width, height, close } as unknown as ImageBitmap)
    return picture
  }
  function present(position: number, advance = 0, playing = true) {
    vi.advanceTimersByTime(advance)
    playhead = position
    const selected = queue.tick(BigInt(position))
    const t: Tick = { epoch: String(epoch), playing, tickUs: String(position), outcome: selected.outcome,
      picture: selected.outcome === 'none' ? null : selected.entry.picture }
    screen.present(t, selected, performance.now(), composition)
    compositor.compositeFrame(position)
  }
  function tick(position: number, advance = 0, playing = true) {
    present(position, advance, playing)
    submit()
    return screen.snapshot()!
  }
  function change(patch: Partial<Inputs> = {}) {
    const exporting = inputs.exporting
    inputs = { ...normal, ...patch }
    if (suspended && !inputs.exporting && exporting) compositor.setSuspended(false)
    for (const notify of listeners) notify()
  }
  function rendered() {
    expect(stage.children.at(-1)).toBe(overlay)
    expect(stage.getChildIndex(background)).toBe(0)
    expect(stage.getChildIndex(output)).toBe(1)
    const shown = output.visible ? output.children : stage.children.slice(2, -1)
    expect(shown).toHaveLength(1)
    if (shown[0] === pixi) return 'pixi-' + time
    const sprite = shown[0] as Sprite
    expect(sprite.texture.destroyed).toBe(false)
    if (sprite.texture instanceof RenderTexture) return frozen.get(sprite.texture)!
    return sprite.texture.source.resource.pixel as string
  }
  function dispose() {
    detach()
    queue.clear()
    for (const close of closes) expect(close).toHaveBeenCalledOnce()
    for (const spy of [destroy, release, sprites]) {
      const total = canvases.length + (spy === release ? 0 : frozen.size) - Number(spy === sprites && renderFailed)
      expect(new Set(spy.mock.contexts).size).toBe(total)
      expect(spy.mock.calls).toHaveLength(total)
    }
    expect(stage.children).toEqual([background, output, overlay])
  }
  edit()
  return { composition, original, tick, present, arrive, begin, edit, screen, rendered, change, dispose, app, submit, queue, availability, clear,
    failRender() {
      renderFailed = true
      render.mockImplementationOnce(({ target }) => { frozen.set(target, 'failed'); throw Error('render') })
    },
    deny, retry, transport, report, render, frozen, detach, compositor, read, canvases, draws, output,
    advance(ms: number) { vi.advanceTimersByTime(ms) },
    bound(value: boolean) { bound = value },
    state: () => ({ sessions, suspended, composites }), snapshot: () => screen.snapshot()!,
    ready(value: boolean) { ready = value }, fail() { fail = true } }
}

test('a plain denial keeps composing through pause without a snapshot or report', () => {
  const f = fixture()
  f.transport(true)
  f.screen.control({ kind: 'clear', reason: 'denied' })
  f.transport(false)
  expect(f.tick(9, 0, false)).toMatchObject({ owner: 'pixi', reason: 'denied', yields: 0 })
  expect(f.rendered()).toBe('pixi-9')
  expect(f.render).not.toHaveBeenCalled()
  expect(f.report).not.toHaveBeenCalled()
  f.dispose()
})

test('a paused denial renders only the live scene before closing sessions and reporting, then replaces it on the due tick', () => {
  const f = fixture()
  f.tick(7, 0, false)
  const count = f.state().composites
  f.deny()
  expect(f.render).toHaveBeenCalledOnce()
  const { target, container } = f.render.mock.calls[0]![0]
  expect(container).toBe(f.output)
  expect(target.source).toMatchObject({ pixelWidth: 4, pixelHeight: 2 })
  expect(f.report).toHaveBeenCalledWith({ view: '1', revision: '1' })
  expect(f.report).toHaveReturnedWith({ sessions: false, suspended: true, pixel: 'pixi-7' })
  expect(f.canvases).toHaveLength(0)
  f.transport(true)
  f.retry()
  expect(f.tick(8)).toMatchObject({ owner: 'yielded', positionUs: 7, picture: null, yields: 1, taken: 0 })
  expect(f.rendered()).toBe('pixi-7')
  const picture = f.arrive(9)
  expect(f.tick(9)).toMatchObject({ owner: 'engine', picture, ownerCompositeCount: count,
    yields: 1, taken: 1, yieldGiveBacks: {}, snapshotMs: expect.any(Number), yieldToPictureMs: expect.any(Number) })
  expect(f.rendered()).toBe(picture.id)
  expect(target.destroyed).toBe(true)
  expect(console.info).toHaveBeenCalledTimes(2)
  expect(console.info).toHaveBeenNthCalledWith(1, expect.stringContaining('[native-video] yielded view=1 revision=1 snapshotMs='))
  expect(console.info).toHaveBeenNthCalledWith(2, '[native-video] yield outcome taken view=1 revision=1')
  f.dispose()
})

test.each(['denied', 'refused', 'failed', 'first'] as const)('retry %s lends the frozen scene until Pixi binds and only slowness blocks another offer', outcome => {
  const f = fixture()
  f.tick(1)
  f.deny()
  const [target] = f.frozen.keys()
  f.ready(false)
  f.retry()
  f.tick(2)
  if (outcome === 'first') vi.advanceTimersByTime(limits.firstMs + 1)
  else f.screen.control({ kind: 'clear', reason: outcome })
  expect(f.snapshot()).toMatchObject({ owner: 'pixi', reason: outcome, yieldGiveBacks: { [outcome]: 1 }, taken: 0 })
  expect(f.state().sessions).toBe(true)
  expect(f.rendered()).toBe('pixi-1')
  expect(target!.destroyed).toBe(false)
  f.ready(true)
  f.tick(3)
  expect(f.rendered()).toBe('pixi-3')
  expect(target!.destroyed).toBe(true)
  f.retry()
  f.deny()
  f.change()
  if (outcome === 'first') {
    expect(f.report).toHaveBeenCalledOnce()
    expect(f.snapshot().owner).toBe('pixi')
    f.edit()
    f.deny()
  }
  expect(f.report).toHaveBeenCalledTimes(2)
  expect(f.snapshot()).toMatchObject({ owner: 'yielded', yields: 2, yieldGiveBacks: { [outcome]: 1 } })
  f.dispose()
})

test('a repeated offer for the same revision waits for pause and is consumed exactly once', () => {
  const f = fixture()
  f.deny()
  f.retry()
  f.screen.control({ kind: 'clear', reason: 'denied' })
  f.transport(true)
  f.deny()
  f.change()
  expect(f.report).toHaveBeenCalledOnce()
  expect(f.snapshot().owner).toBe('pixi')
  f.transport(false)
  f.change()
  const scope = { view: '1', revision: '1' }
  expect(f.report.mock.calls.flat()).toEqual([scope, scope])
  f.retry()
  const picture = f.arrive(1)
  expect(f.tick(1)).toMatchObject({ owner: 'engine', picture, taken: 1 })
  f.dispose()
})

test('a successor view ends the previous yield and can yield even at the same revision', () => {
  const f = fixture()
  f.deny()
  f.edit(true)
  expect(f.snapshot()).toMatchObject({ owner: 'pixi', yieldGiveBacks: { ended: 1 } })
  f.deny()
  expect(f.snapshot().owner).toBe('yielded')
  expect(f.report.mock.calls.flat()).toEqual([{ view: '1', revision: '1' }, { view: '2', revision: '1' }])
  f.dispose()
})

test('preparation without a selection cannot outlive the yield deadline even across playback breaks', () => {
  const f = fixture()
  f.deny()
  vi.advanceTimersByTime(limits.firstMs - 1)
  f.screen.control({ kind: 'preparing' })
  f.transport(true)
  f.begin()
  expect(f.snapshot().owner).toBe('yielded')
  vi.advanceTimersByTime(2)
  expect(f.snapshot()).toMatchObject({ owner: 'pixi', yieldGiveBacks: { first: 1 } })
  expect(f.availability.mock.calls).toEqual([[{ view: '1', revision: '1', reason: 'first' }]])
  f.retry()
  f.arrive(0)
  expect(f.tick(0).owner).toBe('pixi')
  f.dispose()
})

test('snapshot failure releases the target and leaves the live scene and sessions alone', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const f = fixture()
  f.failRender()
  f.deny()
  f.change()
  expect(f.report).not.toHaveBeenCalled()
  expect(f.state().sessions).toBe(true)
  expect(f.rendered()).toBe('pixi-0')
  expect([...f.frozen.keys()].every(t => t.destroyed)).toBe(true)
  expect(f.render).toHaveBeenCalledOnce()
  f.dispose()
})

test('capture cannot read the outgoing yield texture even if all active clips have bound', async () => {
  const f = fixture()
  f.tick(1)
  f.deny()
  f.ready(false)
  let wake!: FrameRequestCallback
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { wake = cb })
  const read = vi.fn(async () => f.rendered())
  const capture = f.screen.captureAt(2, read)
  expect(read).not.toHaveBeenCalled()
  expect(f.snapshot().waitingForClear).toBe(true)
  f.clear()
  expect(f.snapshot().yieldGiveBacks).toEqual({ capture: 1 })
  expect(f.rendered()).toBe('pixi-1')
  f.ready(true)
  wake(0)
  expect(await capture).toBe('pixi-2')
  f.dispose()
})

test('a replacement panel retires the frozen scene without yielding twice or leaking its deadline', () => {
  const f = fixture()
  f.deny()
  const [target] = f.frozen.keys()
  const app = { stage: new Container() } as unknown as Application
  const next = { stage: app.stage.addChild(new Container()), presentationSnapshot: () => ({ ownerCompositeCount: 0 }) } as unknown as Compositor
  const stop = f.screen.attach(app, next, { read: f.read, subscribe: () => () => {} }, () => 0)
  expect(target!.destroyed).toBe(true)
  vi.advanceTimersByTime(limits.firstMs + 1)
  expect(f.snapshot()).toMatchObject({ owner: 'pixi', yields: 1, yieldGiveBacks: { ended: 1 } })
  stop()
  f.dispose()
})

test('the due picture replaces Pixi below overlays, survives breaks and bridges cold decoder startup', () => {
  const f = fixture()
  const a = f.arrive(1)
  expect(f.tick(0).owner).toBe('pixi')
  expect(f.rendered()).toBe('pixi-0')
  const count = f.state().composites
  expect(f.tick(1).picture).toEqual(a)
  expect(f.rendered()).toBe(a.id)
  f.begin()
  expect(f.tick(0).tick?.outcome).toBe('hold')
  f.screen.control({ kind: 'preparing' })
  f.queue.begin()
  f.tick(0)
  expect(f.rendered()).toBe(a.id)
  f.edit()
  const b = f.arrive(2)
  expect(f.tick(3).tick?.outcome).toBe('late')
  expect(f.rendered()).toBe(b.id)
  expect(f.state()).toEqual({ sessions: false, suspended: true, composites: count })
  f.ready(false)
  f.change({ crop: true })
  expect(f.state().composites).toBe(count)
  f.clear()
  expect(f.state().composites).toBeGreaterThan(count)
  expect(f.rendered()).toBe(b.id)
  f.arrive(4)
  f.tick(4)
  expect(f.rendered()).toBe(b.id)
  expect(f.snapshot()).toMatchObject({ positionUs: 2, picture: b, ticks: { none: 2, exact: 1, late: 1, hold: 2 } })
  f.ready(true)
  expect(f.tick(5).picture).toBeNull()
  expect(f.rendered()).toBe('pixi-5')
  expect(f.snapshot().positionUs).toBe(5)
  f.dispose()
})

const changes: [string, Partial<Inputs>][] = [
  ['hidden', { visible: false }], ['export', { exporting: true }], ['nested', { root: false }],
  ['transform', { transform: true }], ['color', { color: true }], ['effect', { effect: true }],
  ['crop', { crop: true }], ['path', { path: true }], ['monitor', { monitor: true }],
  ['decode', { settings: { ...normal.settings, decode_engine: 'ffmpeg' } }],
]

test.each(changes)('%s defers a standing denial and interrupts a yield without another tick', (reason, change) => {
  const f = fixture()
  f.change(change)
  expect(f.snapshot()).toMatchObject({ owner: 'pixi', waitingForClear: false, waits: 0 })
  f.deny()
  expect(f.report).not.toHaveBeenCalled()
  f.change()
  expect(f.snapshot().owner).toBe('yielded')
  f.change(change)
  expect(f.snapshot()).toMatchObject({ owner: 'yielded', waitingForClear: true })
  f.clear()
  expect(f.snapshot()).toMatchObject({ owner: 'pixi', reason, yieldGiveBacks: { [reason]: 1 } })
  f.change()
  f.tick(1)
  expect(f.rendered()).toBe('pixi-1')
  expect(f.report).toHaveBeenCalledOnce()
  f.dispose()
})

test.each(changes)('%s holds the picture until clear and reports only the two edges', (reason, change) => {
  const f = fixture()
  const a = f.arrive(1)
  const count = f.tick(1).ownerCompositeCount
  f.change(change)
  f.change(change)
  f.arrive(2)
  expect(f.tick(2, limits.stallMs - 1)).toMatchObject({
    owner: 'engine', picture: a, waitingForClear: true, waits: 1, reports: 1, ownerCompositeCount: count,
  })
  expect(f.rendered()).toBe(a.id)
  expect(f.state().sessions).toBe(false)
  f.clear()
  expect(f.snapshot()).toMatchObject({ owner: 'pixi', waitingForClear: false, reason, giveBacks: { [reason]: 1 } })
  expect(f.state().suspended).toBe(reason === 'export')
  if (reason !== 'export' && reason !== 'hidden') expect(f.rendered()).toBe('pixi-2')
  f.change({ transform: true })
  f.change({ monitor: true })
  f.change()
  f.change()
  expect(f.availability.mock.calls).toEqual([[reason], ['available']])
  expect(f.tick(2)).toMatchObject({ owner: 'pixi', reason: 'parked', reports: 2 })
  f.edit()
  const b = f.arrive(2)
  expect(f.tick(2).owner).toBe('engine')
  expect(f.rendered()).toBe(b.id)
  f.dispose()
})

test.each(['refused', 'denied', 'failed', 'ended'] as const)('%s clears immediately and cannot present until another opening', reason => {
  const f = fixture()
  f.arrive(1)
  f.tick(1)
  f.screen.control({ kind: 'clear', reason })
  expect(f.snapshot().tick).toBeNull()
  expect(f.rendered()).toBe('pixi-1')
  expect(f.tick(1)).toMatchObject({ owner: 'pixi', reason })
  f.edit(true)
  f.arrive(2)
  expect(f.tick(2).owner).toBe('engine')
  f.dispose()
})

test('without limits a page keeps its picture through a prolonged hold and reports no slowdown', () => {
  const { viewer: _viewer, ...withoutLimits } = opening
  const f = fixture(withoutLimits)
  const held = f.arrive(1)
  f.tick(1, 0, false)
  f.begin()
  f.tick(2, 0, false)
  expect(f.tick(2, limits.firstMs + 1, false)).toMatchObject({ owner: 'engine', picture: held, reports: 0 })
  f.change({ crop: true })
  f.advance(limits.stallMs)
  expect(f.snapshot()).toMatchObject({ waitingForClear: true, clearTimeouts: 0 })
  f.clear()
  f.dispose()
})

test.each(['stall', 'lag', 'first'] as const)('%s gives back only beyond its limit and locks out seeks until an edit', reason => {
  const f = fixture()
  f.arrive(0)
  f.tick(0)
  if (reason === 'first') {
    f.begin()
    f.tick(0, 0, false)
    f.tick(0, limits.firstMs, false)
  } else if (reason === 'stall') f.tick(1, limits.stallMs)
  else {
    for (let i = 1; i <= limits.lagWindowMs + 1; i++) {
      f.arrive(i)
      f.tick(i + limits.lagUs, 1)
    }
    for (let i = 0; i <= limits.lagWindowMs; i++) {
      const pos = limits.lagWindowMs + 2 + i
      f.arrive(pos)
      f.tick(pos + limits.lagUs + 1, 1)
    }
  }
  expect(f.snapshot().owner).toBe('engine')
  expect(f.tick(500, 1, reason !== 'first')).toMatchObject({ reason, owner: 'pixi' })
  f.begin()
  f.arrive(0)
  expect(f.tick(0)).toMatchObject({ owner: 'pixi', reason, giveBacks: { [reason]: 1 }, reports: 1, waitingForClear: false })
  expect(f.availability.mock.calls).toEqual([[{ view: '1', revision: '1', reason }]])
  f.edit()
  f.arrive(1)
  expect(f.tick(1).owner).toBe('engine')
  f.dispose()
})

test.each(['bind', 'submit'])('a failed %s resumes Pixi and rejects only the failed picture', phase => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const f = fixture()
  f.arrive(0)
  f.tick(0)
  if (phase === 'bind') f.fail()
  else vi.mocked(f.app.render).mockImplementationOnce(() => { throw Error('submit') })
  f.arrive(1)
  expect(f.tick(1)).toMatchObject({ owner: 'pixi', reason: 'draw' })
  expect(f.rendered()).toBe('pixi-1')
  f.change()
  expect(f.snapshot().reason).toBe('draw')
  expect(f.tick(1).owner).toBe('pixi')
  f.change({ crop: true })
  f.arrive(2)
  f.tick(2)
  f.change()
  expect(f.snapshot().reason).toBe('waiting')
  expect(f.tick(2).owner).toBe('pixi')
  f.edit()
  f.arrive(2)
  expect(f.tick(2).owner).toBe('engine')
  f.dispose()
})

test('a capture waits for Pixi at the requested time and releases it even after readback failure', async () => {
  const f = fixture()
  const a = f.arrive(1)
  f.tick(1)
  f.ready(false)
  let wake!: FrameRequestCallback
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { wake = cb })
  const read = vi.fn(async () => {
    f.tick(1)
    return f.rendered()
  })
  const anchor = vi.spyOn(f.compositor, 'setAnchorTime')
  const captured = f.screen.captureAt(9, read)
  expect(read).not.toHaveBeenCalled()
  expect(f.tick(1)).toMatchObject({ waitingForClear: true, picture: a })
  wake(0)
  await Promise.resolve()
  expect(f.state().sessions).toBe(false)
  expect(anchor).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  f.clear()
  expect(f.snapshot().reason).toBe('capture')
  f.ready(true)
  wake(0)
  expect(await captured).toBe('pixi-9')
  expect(f.snapshot().reason).toBe('parked')
  expect(f.availability.mock.calls).toEqual([['capture'], ['available']])
  await expect(f.screen.captureAt(8, async () => { throw Error('read') })).rejects.toThrow('read')
  expect(f.availability.mock.calls).toEqual([['capture'], ['available'], ['capture'], ['available']])
  f.edit()
  f.arrive(1)
  expect(f.tick(1).owner).toBe('engine')
  f.dispose()
})

test.for([23, 89, 521])('ownership, progress, continuity and lifetime across mixed events, seed %i', seed => {
  let state = seed
  function pick(n: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor(state * n / 0x100000000)
  }
  const f = fixture()
  let t = 0
  let blocked = false
  let eligible = true
  let stalls = 0
  for (let i = 0; i < 500; i++) {
    const before = f.snapshot()
    const event = pick(14)
    if (event >= 12) {
      f.screen.control({ kind: 'clear' })
      f.change()
      f.edit(pick(2) === 0)
      eligible = true
      blocked = false
      const playing = event === 13
      f.transport(playing)
      const count = f.tick(++t, 0, playing).ownerCompositeCount
      f.deny()
      if (playing) {
        expect(f.snapshot()).toMatchObject({ owner: 'pixi', yields: before.yields })
        expect(f.tick(++t).ownerCompositeCount).toBeGreaterThan(count)
        expect(f.state().sessions).toBe(true)
        f.transport(false)
      }
      const frozen = f.snapshot()
      expect(frozen).toMatchObject({ owner: 'yielded', yields: before.yields + 1 })
      expect(f.report).toHaveBeenCalledTimes(frozen.yields)
      expect(f.rendered()).toBe('pixi-' + t)
      expect(f.state()).toMatchObject({ sessions: false, suspended: true })
      f.retry()
      if (pick(2)) f.transport(true)
      const pixel = f.rendered()
      expect(f.tick(++t).ownerCompositeCount).toBe(frozen.ownerCompositeCount)
      expect(f.rendered()).toBe(pixel)
      const result = pick(4)
      if (result === 0) {
        const picture = f.arrive(t)
        expect(f.tick(t)).toMatchObject({ owner: 'engine', taken: before.taken + 1 })
        expect(f.rendered()).toBe(picture.id)
      } else {
        f.ready(false)
        if (result === 1) f.screen.control({ kind: 'clear', reason: 'denied' })
        else if (result === 2) { f.change({ crop: true }); f.clear() }
        else vi.advanceTimersByTime(limits.firstMs + 1)
        expect(f.snapshot().owner).toBe('pixi')
        expect(f.rendered()).toBe(pixel)
        f.ready(true)
        f.change()
        f.transport(false)
        f.screen.control({ kind: 'clear', reason: 'denied' })
        expect(f.tick(t)).toMatchObject({ owner: 'pixi', yields: frozen.yields })
        expect(f.rendered()).toBe('pixi-' + t)
        f.edit()
      }
      const { taken, yields, yieldGiveBacks } = f.snapshot()
      expect(Object.values(yieldGiveBacks).reduce((n, count) => n + count, taken)).toBe(yields)
      continue
    }
    if (event === 0) {
      f.edit(pick(3) === 0)
      blocked = false
    } else if (event === 1) f.begin()
    else if (event === 2) {
      eligible = !eligible
      f.change({ transform: !eligible })
      if (!eligible) {
        expect(f.snapshot().waitingForClear).toBe(before.owner === 'engine')
        f.clear()
      } else {
        f.edit()
        blocked = false
      }
    } else if (event < 9) f.arrive(++t, 2 + pick(3))
    const stall = event === 11 && before.owner === 'engine' && before.tick?.outcome === 'exact'
    const after = f.tick(t, stall ? limits.stallMs + 1 : 0)
    if (stall) { blocked = true; stalls++ }
    expect(after.giveBacks.stall ?? 0).toBe(stalls)
    if (blocked || !eligible) expect(after.owner).toBe('pixi')
    else if (after.tick?.outcome === 'exact') expect(after.owner).toBe('engine')
    if (after.owner === 'engine') {
      expect(f.state()).toMatchObject({ suspended: true, sessions: false })
      expect(after.ownerCompositeCount).toBe(before.ownerCompositeCount)
      expect(f.rendered()).toBe(after.tick!.picture!.id)
    } else {
      expect(f.state()).toMatchObject({ suspended: false, sessions: true })
      expect(f.rendered()).toBe('pixi-' + t)
      expect(after.ownerCompositeCount).toBeGreaterThan(before.ownerCompositeCount)
    }
  }
  expect(stalls).toBeGreaterThan(0)
  f.dispose()
})

test('a paused edit gets one first-picture window across preparation and serving', () => {
  const f = fixture()
  f.arrive(0)
  f.tick(0, 0, false)
  expect(f.tick(0, limits.firstMs * 2, false).owner).toBe('engine')
  const scope = { view: '1', revision: '2' }
  f.screen.control({ kind: 'preparing', scope })
  f.queue.begin()
  expect(f.tick(0, 0, false).tick?.outcome).toBe('hold')
  f.tick(0, limits.firstMs, false)
  f.screen.control({ ...opening, ...scope })
  expect(f.tick(0, 1, false)).toMatchObject({ owner: 'pixi', reason: 'first' })
  f.edit()
  f.arrive(0)
  expect(f.tick(0, 1, false).owner).toBe('pixi')
  f.edit(true)
  f.arrive(0)
  expect(f.tick(0, 1, false).owner).toBe('engine')
  f.dispose()
})

test('the store subscriptions publish both edges of every edit without a tick and detach together', () => {
  const project = useProjectStore.getState()
  const anchors = useCompositionAnchorStore.getState()
  const { settings } = useAppSettingsStore.getState()
  const group = compositionFixture({ id: 'child' })
  useProjectStore.setState({ summary: summaryFixture({ groups: [group] }) })
  const defaults = { ...settings, ...normal.settings }
  useAppSettingsStore.setState({ settings: defaults })
  const input = stores(() => true, () => false)
  const reasons: (string | null)[] = []
  const stop = input.subscribe(() => reasons.push(pageCondition(input.read(), false)))
  try {
    setTransformOverride('a', { dx: 1, dy: 0 })
    clearTransformOverride('a')
    setColorOverride(['a'], 'outline', { r: 1, g: 2, b: 3, a: 255 })
    setColorOverride(['a'], 'outline', null)
    setEffectDisabled('b', true)
    setEffectDisabled('b', false)
    setTransientOverrides('c', { value: 1 })
    clearTransientOverrides('c')
    beginCrop('a')
    endCrop()
    usePathEditingStore.getState().setLayer('a')
    usePathEditingStore.getState().setLayer(null)
    useCompositionAnchorStore.setState({ previewTargetId: group.id })
    useCompositionAnchorStore.setState({ previewTargetId: null })
    useAppSettingsStore.setState({ settings: { ...defaults, decode_engine: 'ffmpeg' } })
    useAppSettingsStore.setState({ settings: { ...defaults, playback_resolution: 'half' } })
    useAppSettingsStore.setState({ settings: defaults })
    useExportPreviewSuspension.setState({ by: 'agent' })
    useExportPreviewSuspension.setState({ by: null })
  } finally {
    stop()
    useCompositionAnchorStore.setState(anchors)
    useProjectStore.setState(project)
    useAppSettingsStore.setState({ settings })
  }
  expect(reasons).toEqual(['transform', null, 'color', null, 'effect', null, 'effect', null, 'crop', null,
    'path', null, 'nested', null, 'decode', null, null, 'export', null])
})

test('gizmo geometry survives suspension and capture waits for the bound frame of the right Group instance', () => {
  const source = { width: 320, height: 240 }
  const layer = { id: 'clip', params: { kind: 'VideoClip', media_id: 'video' } }
  const clip = { boundFrameTargetUs: 1, boundFramePtsUs: 1, boundFrameFinal: false,
    source: { ring: { containsPts: () => false } } }
  const child = Object.assign(Object.create(CompositionNode.prototype), { clips: new Map([[layer.id, clip]]) })
  const root = Object.assign(Object.create(CompositionNode.prototype), {
    host: { mediaById: () => source }, layerById: new Map([[layer.id, layer]]),
    refs: new Map([['group', { sprite: { node: child } }]]), clips: new Map(), images: new Map(),
    activeMotifs: new Map(), texts: new Map(),
  })
  const target = { layer, path: 'group/', sourceUs: 2 }
  const compositor: Compositor = Object.assign(Object.create(Compositor.prototype), {
    root, viewer: { picture: () => ({}) }, decodePriorityPlanCache: { plan: { activeTargets: [target] } },
  })
  expect(compositor.naturalSizeOf(layer.id)).toEqual({ w: source.width, h: source.height })
  expect(compositor.captureReady()).toBe(false)
  clip.boundFrameTargetUs = target.sourceUs
  expect(compositor.captureReady()).toBe(false)
  clip.boundFrameFinal = true
  expect(compositor.captureReady()).toBe(true)
  target.path = 'other/'
  expect(compositor.captureReady()).toBe(false)
})

test('a paused conversion that never delivers blocks the revision even before the first takeover', () => {
  const f = fixture()
  f.tick(0, 0, false)
  const missing = f.tick(0, limits.firstMs + 1, false)
  expect(missing).toMatchObject({ reason: 'first', giveBacks: {}, ticks: { none: 2 } })
  f.begin()
  f.arrive(1)
  expect(f.tick(1).owner).toBe('pixi')
  f.screen.control({ kind: 'clear' })
  f.edit(true)
  f.arrive(1)
  expect(f.tick(1).owner).toBe('engine')
  f.dispose()
})

test('a resolved break cannot expire during healthy playback', () => {
  const f = fixture()
  f.arrive(0)
  f.tick(0)
  f.begin()
  expect(f.tick(1).tick?.outcome).toBe('hold')
  for (let t = 1; t <= limits.firstMs + 1; t++) {
    f.arrive(t)
    expect(f.tick(t, 1).owner).toBe('engine')
  }
  f.dispose()
})

test('a crop during a hold suspends the first-picture deadline and the hold cannot retake the screen', () => {
  const f = fixture()
  f.arrive(0)
  f.tick(0)
  f.begin()
  f.tick(1)
  f.advance(limits.firstMs)
  f.change({ crop: true })
  expect(f.tick(1, 1)).toMatchObject({ waitingForClear: true, reports: 1 })
  f.clear()
  f.change()
  f.edit()
  expect(f.tick(1)).toMatchObject({ owner: 'pixi', tick: { outcome: 'none' } })
  f.arrive(1)
  expect(f.tick(1).owner).toBe('engine')
  f.change({ crop: true })
  f.begin()
  f.change()
  expect(f.tick(2)).toMatchObject({ owner: 'engine', waitingForClear: true, tick: { outcome: 'hold' } })
  f.edit()
  expect(f.snapshot().waitingForClear).toBe(false)
  f.arrive(2)
  expect(f.tick(3)).toMatchObject({ owner: 'engine', tick: { outcome: 'late' } })
  f.dispose()
})

test('an on-time picture interrupts the lag window', () => {
  const f = fixture()
  const gap = limits.lagUs + 1
  f.arrive(0)
  f.tick(gap)
  f.arrive(gap)
  expect(f.tick(gap, limits.lagWindowMs).tick?.outcome).toBe('exact')
  f.arrive(gap + 1)
  expect(f.tick(2 * gap + 1, 1)).toMatchObject({ owner: 'engine', tick: { outcome: 'late' } })
  f.arrive(gap + 2)
  expect(f.tick(2 * gap + 2, limits.lagWindowMs + 1).reason).toBe('lag')
  f.dispose()
})

test('a stopped ticker still reports initial preparation and a block after the condition clears', () => {
  const f = fixture()
  f.screen.control({ kind: 'preparing' })
  expect(f.snapshot()).toMatchObject({ owner: 'pixi', reason: 'preparing', giveBacks: {} })
  f.edit()
  f.arrive(0)
  f.tick(0)
  expect(f.tick(1, limits.stallMs + 1).reason).toBe('stall')
  f.change({ visible: false })
  expect(f.snapshot().reason).toBe('hidden')
  f.change()
  expect(f.snapshot().reason).toBe('stall')
  f.dispose()
})

test('a Pixi submission failure cannot disqualify a selected engine picture', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const f = fixture()
  f.change({ crop: true })
  f.arrive(1)
  vi.mocked(f.app.render).mockImplementationOnce(() => { throw Error('submit') })
  expect(f.tick(1).reason).toBe('crop')
  f.change()
  expect(f.tick(1).owner).toBe('pixi')
  f.edit()
  const picture = f.arrive(1)
  expect(f.tick(1)).toMatchObject({ owner: 'engine', picture, giveBacks: {} })
  f.dispose()
})

test('each new bitmap is copied once, updated in place or resized, immediately above Pixi', () => {
  const f = fixture()
  const first = f.arrive(0)
  f.tick(0)
  const sprite = f.app.stage.children[f.app.stage.getChildIndex(f.output) + 1] as Sprite
  expect(sprite).toBeInstanceOf(Sprite)
  const update = vi.spyOn(sprite.texture.source, 'update')
  f.tick(0)
  expect(f.draws).toEqual([first.id])
  expect(update).not.toHaveBeenCalled()
  const second = f.arrive(1)
  f.tick(1)
  expect(update).toHaveBeenCalledOnce()
  expect(f.draws).toEqual([first.id, second.id])
  const wider = f.arrive(2, 8)
  f.tick(2)
  expect(f.canvases.at(-1)).toMatchObject({ width: wider.width, height: wider.height })
  const taller = f.arrive(3, 8, 6)
  f.tick(3)
  expect(f.canvases.at(-1)).toMatchObject({ width: taller.width, height: taller.height })
  expect(f.rendered()).toBe(taller.id)
  f.dispose()
})

test('capture requires a bound frame even when Pixi has replaced the snapshot', async () => {
  const f = fixture()
  f.arrive(1)
  f.tick(1)
  f.bound(false)
  let wake!: FrameRequestCallback
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { wake = fn })
  const read = vi.fn(async () => f.rendered())
  const result = f.screen.captureAt(2, read)
  expect(f.snapshot().waitingForClear).toBe(true)
  f.clear()
  wake(0)
  await Promise.resolve()
  expect(f.snapshot().picture).toBeNull()
  expect(read).not.toHaveBeenCalled()
  f.bound(true)
  wake(0)
  expect(await result).toBe('pixi-2')
  f.dispose()
})

test('a capture keeps its pin until readback finishes and rejects a competing capture', async () => {
  const f = fixture()
  let finish!: () => void
  const result = f.screen.captureAt(9, () => new Promise<void>(resolve => { finish = resolve }))
  await expect(f.screen.captureAt(3, async () => f.rendered())).rejects.toThrow('in progress')
  expect(f.compositor.viewer?.captureUs).toBe(9)
  finish()
  await result
  expect(f.compositor.viewer?.captureUs).toBeUndefined()
  f.dispose()
})

test.each(['timeout', 'export', 'hidden', 'detach'])('a waiting capture rejects and unpins on %s', async stop => {
  const f = fixture()
  f.arrive(1)
  f.tick(1)
  f.bound(false)
  const bridge = f.compositor.viewer!
  let wake!: FrameRequestCallback
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { wake = fn })
  const read = vi.fn(async () => f.rendered())
  const result = f.screen.captureAt(7, read)
  expect(bridge.captureUs).toBe(7)
  if (stop === 'timeout') {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.advanceTimersByTime(limits.firstMs)
  }
  if (stop === 'export') f.change({ exporting: true })
  if (stop === 'hidden') f.change({ visible: false })
  if (stop === 'detach') {
    f.detach()
    f.read.mockClear()
  }
  f.bound(true)
  wake(0)
  await expect(result).rejects.toThrow('unavailable')
  expect(read).not.toHaveBeenCalled()
  expect(bridge.captureUs).toBeUndefined()
  if (stop === 'detach') {
    expect(f.read).not.toHaveBeenCalled()
    expect(f.availability.mock.calls).toEqual([['capture']])
  }
  else {
    expect(f.snapshot().waitingForClear).toBe(stop !== 'timeout')
    f.clear()
    expect(f.snapshot().reason).toBe(stop === 'timeout' ? 'parked' : stop)
    f.change()
    f.edit()
    f.arrive(1)
    expect(f.tick(1).owner).toBe('engine')
  }
  f.dispose()
})

test('detach removes the bridge, store subscriptions and render failure observer', () => {
  const f = fixture()
  expect(f.compositor.viewer).toBeDefined()
  expect(previewRenderFailures.has(f.app)).toBe(true)
  f.detach()
  expect(f.compositor.viewer).toBeUndefined()
  expect(previewRenderFailures.has(f.app)).toBe(false)
  f.read.mockClear()
  f.change({ crop: true })
  expect(f.read).not.toHaveBeenCalled()
  f.dispose()
})

test('a replacement panel reports its state before any tick and survives late detach of the old panel', () => {
  const f = fixture()
  f.arrive(0)
  f.tick(0)
  f.change({ crop: true })
  const app = { stage: new Container() } as unknown as Application
  const next = { app, stage: app.stage.addChild(new Container()), presentationSnapshot: () => ({ ownerCompositeCount: 0 }) } as unknown as Compositor
  const detach = f.screen.attach(app, next, {
    read: () => ({ ...normal, exporting: true }),
    subscribe: () => () => {},
  }, () => 0)
  expect(f.compositor.viewer).toBeUndefined()
  expect(previewRenderFailures.has(f.app)).toBe(false)
  expect(f.snapshot().reason).toBe('export')
  expect(f.availability.mock.calls).toEqual([['crop'], ['export']])
  f.detach()
  expect(next.viewer).toBeDefined()
  expect(f.screen.snapshot()?.reason).toBe('export')
  detach()
  expect(next.viewer).toBeUndefined()
  f.dispose()
})

test.each(['clear', 'preparing'] as const)('a short export holds the original canvas until %s wins', order => {
  const f = fixture()
  const held = f.arrive(1)
  f.tick(1)
  f.change({ exporting: true })
  f.change()
  f.arrive(2)
  expect(f.tick(2, limits.stallMs - 1)).toMatchObject({ waitingForClear: true, picture: held, reports: 2 })
  expect(f.state()).toMatchObject({ sessions: false, suspended: true })
  expect(f.rendered()).toBe(held.id)
  if (order === 'clear') {
    f.clear()
    expect(f.snapshot()).toMatchObject({ owner: 'pixi', reason: 'parked', waitingForClear: false })
  }
  f.screen.control({ kind: 'preparing', scope: { view: '1', revision: '2' } })
  f.queue.begin()
  f.advance(limits.stallMs)
  expect(f.tick(2, 0, false)).toMatchObject({ waitingForClear: false, clearTimeouts: 0, owner: order === 'clear' ? 'pixi' : 'engine' })
  f.edit()
  const fresh = f.arrive(2)
  expect(f.tick(2)).toMatchObject({ owner: 'engine', picture: fresh })
  expect(f.availability.mock.calls).toEqual([['export'], ['available']])
  f.dispose()
})

test('an edit crossing a park cannot wake a yielded panel while the condition lasts', () => {
  const f = fixture()
  f.deny()
  f.change({ path: true })
  f.edit()
  expect(f.snapshot()).toMatchObject({ waitingForClear: true, owner: 'yielded' })
  f.clear()
  expect(f.snapshot().yieldGiveBacks).toEqual({ path: 1 })
  const bridge = f.compositor.viewer!
  f.detach()
  f.change()
  bridge.refresh()
  expect(f.availability.mock.calls).toEqual([['path']])
  f.dispose()
})

test('a submission failure while waiting cannot open Pixi ahead of decoder return', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const f = fixture()
  const picture = f.arrive(1)
  f.tick(1)
  f.change({ transform: true })
  vi.mocked(f.app.render).mockImplementationOnce(() => { throw Error('submit') })
  f.submit()
  expect(f.snapshot()).toMatchObject({ waitingForClear: true, picture, giveBacks: {} })
  expect(f.state().sessions).toBe(false)
  f.clear()
  expect(f.state().sessions).toBe(true)
  f.dispose()
})

test('a paused park expires at the stall limit even across input changes and a late clear is inert', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const f = fixture()
  const held = f.arrive(1)
  f.tick(1, 0, false)
  f.ready(false)
  f.change({ crop: true })
  f.advance(limits.stallMs - 1)
  f.change({ path: true })
  expect(f.snapshot()).toMatchObject({ waitingForClear: true, owner: 'engine', clearTimeouts: 0 })
  expect(f.state().sessions).toBe(false)
  f.advance(1)
  const expired = f.snapshot()
  expect(expired).toMatchObject({ owner: 'pixi', reason: 'path', waitingForClear: false, clearTimeouts: 1,
    waits: 1, reports: 1, giveBacks: { path: 1 }, tick: null })
  expect(f.state().sessions).toBe(true)
  expect(f.rendered()).toBe(held.id)
  f.clear()
  expect(f.snapshot()).toEqual(expired)
  expect(warn.mock.calls).toEqual([[expect.stringMatching(/native-video.*timed out.*software/)]])
  f.change()
  f.ready(true)
  expect(f.tick(2)).toMatchObject({ owner: 'pixi', reason: 'parked', reports: 2 })
  expect(f.rendered()).toBe('pixi-2')

  f.edit()
  f.arrive(3)
  f.tick(3, 0, false)
  f.change({ transform: true })
  f.change()
  f.advance(limits.stallMs)
  expect(f.snapshot()).toMatchObject({ owner: 'pixi', reason: 'parked', clearTimeouts: 2, reports: 4 })
  expect(warn).toHaveBeenCalledTimes(2)
  f.dispose()
})

test('clear cancels the park timer even without a successor opening', () => {
  const f = fixture()
  f.arrive(1)
  f.tick(1)
  f.change({ crop: true })
  f.clear()
  f.advance(limits.stallMs)
  expect(f.snapshot()).toMatchObject({ clearTimeouts: 0, owner: 'pixi', giveBacks: { crop: 1 } })
  f.dispose()
})

test('disposing a waiting panel cancels its deadline', () => {
  const f = fixture()
  f.arrive(1)
  f.tick(1)
  const timers = vi.getTimerCount()
  f.change({ crop: true })
  f.dispose()
  expect(vi.getTimerCount()).toBe(timers)
})

test('a crossing edit cannot cancel a park deadline while the page remains unavailable', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const f = fixture()
  f.arrive(1)
  f.tick(1)
  f.change({ effect: true })
  f.advance(limits.stallMs - 1)
  f.edit()
  f.advance(1)
  expect(f.snapshot()).toMatchObject({ owner: 'pixi', reason: 'effect', clearTimeouts: 1 })
  f.dispose()
})

test('an earlier yield expiry ends the wait without a second expiry', () => {
  const f = fixture()
  f.deny()
  f.advance(limits.firstMs - 1)
  f.change({ path: true })
  f.advance(1)
  expect(f.snapshot()).toMatchObject({ owner: 'pixi', yieldGiveBacks: { first: 1 }, waitingForClear: false })
  f.advance(limits.stallMs)
  expect(f.snapshot().clearTimeouts).toBe(0)
  f.dispose()
})

test('only a completed preview render submits the bound picture to the E2E screen', () => {
  vi.stubEnv('VITE_WEFTCUT_E2E', '1')
  const f = fixture()
  const first = f.arrive(1)
  let during
  vi.mocked(f.original).mockImplementationOnce(() => { during = f.snapshot() })
  expect(f.tick(1)).toMatchObject({ submitted: first, renderFailures: 0 })
  expect(during).toMatchObject({ picture: first, submitted: null, renderFailures: 0 })
  expect(vi.mocked(f.original).mock.contexts).toEqual([f.app])
  const next = f.arrive(2)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(f.original).mockImplementationOnce(() => {
    during = f.snapshot()
    throw Error('submit')
  })
  expect(f.tick(2)).toMatchObject({ submitted: first, renderFailures: 1, owner: 'pixi', reason: 'draw' })
  expect(during).toMatchObject({ picture: next, submitted: first })
  f.submit()
  expect(f.snapshot()).toMatchObject({ submitted: null, renderFailures: 1 })
  f.dispose()
  expect(f.app.render).toBe(f.original)
})

test('ordinary viewers install no render wrapper or submission fields', () => {
  vi.stubEnv('VITE_WEFTCUT_E2E', '0')
  const f = fixture()
  f.arrive(1)
  expect(f.app.render).toBe(f.original)
  expect(f.tick(1)).not.toHaveProperty('submitted')
  expect(f.snapshot()).not.toHaveProperty('renderFailures')
  f.dispose()
})

test('a Pixi render cannot stamp a lent picture that never reached engine submission', () => {
  vi.stubEnv('VITE_WEFTCUT_E2E', '1')
  const stages = createPageStages()
  const f = fixture(opening, stages)
  const picture = f.arrive(1)
  f.present(1)
  const row = stages.pending(picture)!
  expect(row.updated).toBeDefined()
  f.ready(false)
  f.change({ crop: true })
  f.clear()
  f.submit()
  expect(f.original).toHaveBeenCalledOnce()
  expect(f.rendered()).toBe(picture.id)
  expect(f.snapshot()).toMatchObject({ owner: 'pixi', picture, submitted: null })
  expect(row.rendering).toBeUndefined()
  expect(row.rendered).toBeUndefined()
  f.dispose()
})

test('a second tick selecting the same picture before submission keeps its first tick time', () => {
  vi.stubEnv('VITE_WEFTCUT_E2E', '1')
  const stages = createPageStages()
  const f = fixture(opening, stages)
  const picture = f.arrive(1)
  f.advance(1)
  const first = performance.timeOrigin + performance.now()
  f.present(1)
  expect(stages.pending(picture)?.tick).toBe(first)
  f.present(2, 1)
  expect(f.snapshot().tick).toMatchObject({ outcome: 'late', picture })
  expect(f.original).not.toHaveBeenCalled()
  f.submit()
  const [row] = stages.snapshot().rows
  expect(row!.rendered).toBeGreaterThan(first)
  expect(row!.tick).toBe(first)
  f.dispose()
})

test('a Pixi render with the outgoing picture still lent clears the submitted identity', () => {
  vi.stubEnv('VITE_WEFTCUT_E2E', '1')
  const f = fixture()
  const picture = f.arrive(1)
  expect(f.tick(1).submitted).toEqual(picture)
  f.ready(false)
  f.change({ crop: true })
  f.clear()
  f.submit()
  expect(f.rendered()).toBe(picture.id)
  expect(f.snapshot()).toMatchObject({ owner: 'pixi', picture, submitted: null })
  f.dispose()
})

test('paused replacements fill the composition even with a rounded backing store or reused texture', () => {
  const f = fixture()
  Object.assign(f.composition, { width: 321, height: 239 })
  for (const [width, height] of [[321, 239], [161, 120], [81, 60], [81, 60]]) {
    f.edit()
    const picture = f.arrive(7, width, height)
    expect(f.tick(7, 0, false)).toMatchObject({ owner: 'engine', picture, positionUs: 7, reports: 0, giveBacks: {} })
    const sprite = f.app.stage.children[2] as Sprite
    expect(sprite).toMatchObject({ x: 0, y: 0, ...f.composition })
    expect(sprite.texture.source).toMatchObject({ pixelWidth: width, pixelHeight: height })
    expect(f.rendered()).toBe(picture.id)
    if (width === 81) Object.assign(f.composition, { width: 323, height: 238 })
  }
  expect(f.canvases).toHaveLength(3)
  expect(f.availability).not.toHaveBeenCalled()
  f.dispose()
})
