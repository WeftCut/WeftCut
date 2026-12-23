import { expect, test, vi } from 'vitest'
import type { Ticker } from 'pixi.js'
import type { ClockBridge, Observation, Open } from '../../../shared/nativeViewer'
import { summaryFixture, ROOT_ID } from '../../testing/summaryFixture'
import { useProjectStore } from '../../state/projectStore'
import { PreviewAudioEngine } from '../audio/PreviewAudioEngine'
import type { AudioGraph } from '../audio/AudioGraph'
import type { Compositor } from '../Compositor'
import { stageSnapshot, setStageProfiling } from '../perf/stageTimers'
import { PlaybackEngine } from '../PlaybackEngine'
import { createClock } from './clock'
import { observe } from './page'

const open: Open = { kind: 'open', view: '1', revision: '1', firstEpoch: String(1n << 63n), root: ROOT_ID, cadenceMs: 30 }

test('moving corrections use raw time on cadence and silence does not invent a seek', () => {
  const samples: Observation[] = []
  const clock = createClock(s => samples.push(s))
  const tick = (rawUs: number, nowMs: number) => clock.tick({
    target: ROOT_ID, positionUs: 0, rawUs, playing: true, nowMs,
  })
  clock.control(open)
  clock.request(true)
  tick(101, 0)
  tick(200, open.cadenceMs - 1)
  tick(300, open.cadenceMs)
  tick(400, 10_000)
  expect(samples).toMatchObject([101, 300, 400].map((us, i) => ({
    epoch: open.firstEpoch, sequence: String(i + 1), playing: true, audibleUs: String(us),
    pageObservedUs: String([0, open.cadenceMs * 1000, 10_000_000][i]),
  })))
})

test('paused moves, preview during play, nested targets and root return each announce one discontinuity', () => {
  const samples: Observation[] = []
  const clock = createClock(s => samples.push(s))
  const tick = (positionUs: number, target = ROOT_ID, preview = false) => clock.tick({
    target, positionUs, rawUs: preview ? null : 0, playing: preview, nowMs: 0,
  })
  tick(0)
  clock.control(open)
  tick(0)
  tick(0)
  tick(50)
  clock.request(true)
  clock.interrupt()
  tick(100, ROOT_ID, true)
  tick(100, ROOT_ID, true)
  tick(100, 'nested')
  tick(200, 'nested')
  clock.request(false)
  tick(200)
  clock.control({ kind: 'clear' })
  tick(300)
  expect(samples.map(s => s.kind === 'nested' ? s.kind : [s.audibleUs, s.playing]))
    .toEqual([['0', false], ['50', false], ['100', false], 'nested', ['200', false]])
  expect(samples.map(s => BigInt(s.epoch))).toEqual(samples.map((_, i) => BigInt(open.firstEpoch) + BigInt(i)))
})

test('the real transport reads once per visible tick and coalesces seek preparation and the end jump', async () => {
  vi.useFakeTimers()
  const samples: Observation[] = []
  const bridge: ClockBridge = { connect(control) { control(open) }, observe(s) { samples.push(s) } }
  vi.stubGlobal('window', { __weftcutClock: bridge })
  const summary = summaryFixture({ root: { duration_us: 5_000_000 } })
  const old = useProjectStore.getState()
  useProjectStore.setState({ summary })
  const ctx = { state: 'running', currentTime: 1, getOutputTimestamp: vi.fn(() => ({})) }
  const graph = { ctx, resume: async () => {}, dispose() {} } as unknown as AudioGraph
  const audio = new PreviewAudioEngine(graph, () => null)
  audio.setProject(summary, ROOT_ID)
  const compositeFrame = vi.fn()
  const compositor = { setOutputClock() {}, setMasterPlayState() {}, setAnchorTime() {}, noteFrameInterval() {},
    setScrubbing() {}, noteSeekWhilePlaying() {}, compositeFrame } as unknown as Compositor
  let tick!: () => void
  const ticker = { add(cb: () => void) { tick = cb }, remove() {}, elapsedMS: 0, lastTime: 0 } as unknown as Ticker
  const engine = new PlaybackEngine({ ticker, audio, compositor })
  let visible = true
  engine.observer = observe(audio, () => visible)
  try {
    tick()
    audio.play()
    tick()
    await vi.advanceTimersByTimeAsync(0)
    ctx.currentTime += 0.023
    ctx.getOutputTimestamp.mockClear()
    tick()
    expect(ctx.getOutputTimestamp).toHaveBeenCalledOnce()
    expect(compositeFrame).toHaveBeenLastCalledWith(0)
    expect(samples.at(-1)).toMatchObject({ playing: true, audibleUs: '13000' })
    for (const seek of [66_667, 0, 0]) {
      audio.seek(seek)
      tick()
      await vi.advanceTimersByTimeAsync(0)
      tick()
      expect(samples.at(-1)).toMatchObject({ playing: true, audibleUs: String(seek) })
    }
    visible = false
    ctx.currentTime += 6
    await vi.advanceTimersByTimeAsync(open.cadenceMs)
    tick()
    expect(samples.at(-1)).toMatchObject({ playing: true })
    visible = true
    tick()
    tick()
    expect(samples.at(-1)).toMatchObject({ playing: false, audibleUs: '4966667' })
    expect(samples.map(s => BigInt(s.epoch))).toEqual([0n, 1n, 2n, 3n, 4n, 5n].map(i => BigInt(open.firstEpoch) + i))
  } finally {
    engine.dispose()
    audio.dispose()
    useProjectStore.setState(old)
  }
})

test('a different first tick after reopening still uses the assigned first epoch', () => {
  const send = vi.fn()
  const clock = createClock(send)
  const paused = { target: ROOT_ID, positionUs: 10, rawUs: 10, playing: false, nowMs: 0 }
  clock.control(open)
  clock.tick(paused)
  const firstEpoch = String(BigInt(open.firstEpoch) + 1n)
  clock.control({ ...open, revision: '2', firstEpoch })
  clock.tick({ ...paused, positionUs: 20, rawUs: 20 })
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ epoch: firstEpoch, sequence: '1', audibleUs: '20' }))
})

test('only changes of play request break continuity, including a pause and restart between ticks', () => {
  const samples: Observation[] = []
  const clock = createClock(value => samples.push(value))
  clock.control(open)
  const tick = (playing: boolean) => clock.tick({ target: ROOT_ID, positionUs: 0, rawUs: 0, playing, nowMs: 0 })
  tick(false)
  clock.request(true)
  tick(false)
  clock.request(true)
  tick(true)
  clock.request(true)
  tick(true)
  clock.request(false)
  clock.request(true)
  tick(true)
  clock.request(false)
  tick(false)
  expect(samples).toMatchObject([false, true, true, false].map((playing, i) => ({
    playing, epoch: String(BigInt(open.firstEpoch) + BigInt(i)), sequence: '1',
  })))
})

test('observer work belongs to the full tick and stays outside the clock and anchor stages', () => {
  vi.useFakeTimers()
  vi.advanceTimersByTime(1)
  let tick!: () => void
  const ticker = { add(cb: () => void) { tick = cb }, remove() {}, elapsedMS: 0, lastTime: 0 } as unknown as Ticker
  const audio = { onStateChange: () => vi.fn(), onSeek: () => vi.fn(), isPlaying: () => false,
    positionUs: () => 0 } as unknown as PreviewAudioEngine
  const compositor = { setOutputClock() {}, setMasterPlayState() {}, setAnchorTime() {}, noteFrameInterval() {},
    compositeFrame() {} } as unknown as Compositor
  const engine = new PlaybackEngine({ ticker, audio, compositor })
  const cost = 3
  engine.observer = { tick() { vi.advanceTimersByTime(cost) }, dispose() {} }
  setStageProfiling(true)
  try {
    tick()
    expect(stageSnapshot().byStage).toMatchObject({
      tickTotal: { frames: 1, totalMs: cost },
      clockTick: { frames: 1, totalMs: 0 },
      anchor: { frames: 1, totalMs: 0 },
    })
  } finally {
    setStageProfiling(false)
    engine.dispose()
  }
})
