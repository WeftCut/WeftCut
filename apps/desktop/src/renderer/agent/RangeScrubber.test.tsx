// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import i18n from '../i18n'
import type { ChangedRange } from '../../shared/review'
import { ROOT_ID, summaryFixture } from '../testing/summaryFixture'
import { useProjectStore } from '../state/projectStore'
import { playheadTimeUs, setPlayheadTimeUs } from '../state/playheadStore'
import { openComposition } from '../state/compositionAnchorStore'
import { RangeScrubber, formatScrubTime, scrubberWindow } from './RangeScrubber'

const S = 1_000_000
const span = (s: number, e: number, cls: ChangedRange['class'] = 'modified'): ChangedRange => ({
  composition_id: ROOT_ID, class: cls, t_start_us: s * S, t_end_us: e * S,
  before_start_us: s * S, before_end_us: e * S, source: 'review', change_ids: ['Layer:a'],
})

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  useProjectStore.getState().apply(summaryFixture({ root: { duration_us: 30 * S } }))
  openComposition(ROOT_ID, null)
  setPlayheadTimeUs(0)
})
afterEach(() => cleanup())

describe('scrubberWindow', () => {
  it('maps a span range with lead-in and tail, clamped to the composition duration', () => {
    const w = scrubberWindow(span(10, 12), 30 * S)
    expect(w.cut).toBe(false)
    expect([w.fromUs, w.stopUs]).toEqual([9 * S, 12.5 * S])
    expect(w.bandLeftPct).toBeCloseTo((1 / 3.5) * 100, 3)
    expect(w.bandWidthPct).toBeCloseTo((2 / 3.5) * 100, 3)

    // Near the end of the composition, tail clamps to duration.
    const tail = scrubberWindow(span(29, 30), 30 * S)
    expect([tail.fromUs, tail.stopUs]).toEqual([28 * S, 30 * S])
  })

  it('maps a cut point with equal lead-in and tail around the cut', () => {
    const w = scrubberWindow(span(10, 10, 'removed'), 30 * S)
    expect(w.cut).toBe(true)
    expect([w.fromUs, w.stopUs]).toEqual([8 * S, 12 * S])
    expect(w.bandLeftPct).toBeCloseTo(50, 3)
    expect(w.bandWidthPct).toBe(0)
  })

  it('formats compact scrub times', () => {
    expect(formatScrubTime(9.8 * S)).toBe('0:09.8')
    expect(formatScrubTime(72.4 * S)).toBe('1:12.4')
    expect(formatScrubTime(3661.5 * S)).toBe('1:01:01.5')
  })
})

describe('RangeScrubber', () => {
  it('clamps off-edge when outside the window, shows hover preview, and seeks on drag', () => {
    render(<RangeScrubber range={span(10, 12)} />)
    const slider = screen.getByRole('slider', { name: 'Scrub within this range' })
    slider.getBoundingClientRect = () => ({ left: 100, top: 0, width: 350, height: 16, right: 450, bottom: 16, x: 100, y: 0, toJSON: () => ({}) })

    // Playhead at 0 is before [9s, 12.5s]: clamped to the left edge without seeking.
    const needle = document.querySelector<HTMLElement>('.agent-range-scrubber-needle')!
    const hover = document.querySelector<HTMLElement>('.agent-range-scrubber-hover')!
    expect(needle.style.display).toBe('')
    expect(needle.style.left).toBe('0%')
    expect(needle.dataset.clamped).toBe('before')

    // Hovering previews the cursor position on the track without moving the playhead.
    fireEvent.pointerMove(slider, { clientX: 275 })
    expect(hover.style.display).toBe('')
    expect(parseFloat(hover.style.left)).toBeCloseTo(50, 1)
    expect(playheadTimeUs()).toBe(0)
    fireEvent.pointerLeave(slider)
    expect(hover.style.display).toBe('none')

    // Pointer down at 1/3.5 across the track (x = 200 -> 10.0s), then drag to x = 300 -> 11.0s.
    fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientX: 200 })
    expect(playheadTimeUs()).toBe(10 * S)
    expect(needle.style.display).toBe('')
    expect(needle.dataset.clamped).toBeUndefined()
    expect(parseFloat(needle.style.left)).toBeCloseTo((1 / 3.5) * 100, 1)

    fireEvent.pointerMove(window, { pointerId: 1, clientX: 300 })
    expect(playheadTimeUs()).toBe(11 * S)
    expect(parseFloat(needle.style.left)).toBeCloseTo((2 / 3.5) * 100, 1)
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 300 })

    // Moving the playhead past the window clamps to the right edge.
    act(() => setPlayheadTimeUs(20 * S))
    expect(needle.style.display).toBe('')
    expect(needle.style.left).toBe('100%')
    expect(needle.dataset.clamped).toBe('after')
  })

  it('steps the playhead one frame per arrow from where it is, and keeps the arrow from the window', () => {
    const fps = useProjectStore.getState().summary!.compositions[ROOT_ID]!
    // The playhead sits on frames: read it back as a frame number.
    const frameOf = (us: number) => Math.round((us * fps.fps_num) / (S * fps.fps_den))
    const at = frameOf(10.5 * S)
    act(() => setPlayheadTimeUs(10.5 * S))
    render(<RangeScrubber range={span(10, 12)} />)
    const slider = screen.getByRole('slider', { name: 'Scrub within this range' })
    expect(slider.getAttribute('aria-valuenow')).toBe(String(10.5 * S))
    expect(slider.getAttribute('aria-valuetext')).toBe('0:10.5')
    // The window's own frame-step shortcuts listen on window: none sees it.
    const reached: string[] = []
    const listen = (e: KeyboardEvent) => reached.push(e.key)
    window.addEventListener('keydown', listen)
    try {
      fireEvent.keyDown(slider, { key: 'ArrowRight' })
      expect(frameOf(playheadTimeUs())).toBe(at + 1)
      fireEvent.keyDown(slider, { key: 'ArrowLeft', shiftKey: true })
      expect(frameOf(playheadTimeUs())).toBe(at + 1 - 10)
      expect(reached).toEqual([])
    } finally {
      window.removeEventListener('keydown', listen)
    }
  })
})
