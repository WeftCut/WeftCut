import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ChangedRange } from '../../shared/review'
import { usePointerGesture } from '../hooks/usePointerGesture'
import { playheadClockUs, seekLocalUs, subscribeLocalPlayhead, useAnchorFrame } from '../state/playheadProjection'
import { useProjectStore } from '../state/projectStore'
import { rangePlaySpan } from './rangeWalk'

/** The zoomed window a local range scrubber maps across its track: the range's
 *  lead-in and tail (`rangePlaySpan`), clamped to the composition's duration. */
export interface ScrubberWindow {
  fromUs: number
  stopUs: number
  bandLeftPct: number
  bandWidthPct: number
  cut: boolean
}

export function scrubberWindow(range: Pick<ChangedRange, 't_start_us' | 't_end_us'>, durationUs: number): ScrubberWindow {
  const span = rangePlaySpan(range as ChangedRange)
  const fromUs = Math.max(0, span.fromUs)
  const cap = durationUs > 0 ? Math.max(durationUs, range.t_end_us) : span.stopUs
  const stopUs = Math.max(fromUs + 1, Math.min(span.stopUs, cap))
  const windowUs = stopUs - fromUs
  const cut = range.t_end_us <= range.t_start_us
  const bandLeftPct = Math.max(0, Math.min(100, ((range.t_start_us - fromUs) / windowUs) * 100))
  const bandWidthPct = cut
    ? 0
    : Math.max(0, Math.min(100 - bandLeftPct, ((range.t_end_us - range.t_start_us) / windowUs) * 100))
  return { fromUs, stopUs, bandLeftPct, bandWidthPct, cut }
}

/** Compact scrub-bar time label (`m:ss.d` under an hour, `h:mm:ss.d` above). */
export function formatScrubTime(us: number): string {
  const tenths = Math.max(0, Math.round(us / 100_000))
  const d = tenths % 10
  const totalSec = Math.floor(tenths / 10)
  const s = totalSec % 60
  const m = Math.floor(totalSec / 60) % 60
  const h = Math.floor(totalSec / 3600)
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}.${d}` : `${m}:${pad(s)}.${d}`
}

/** Local zoomed scrubber for the focused changed range: maps the range's
 *  lead-in, changed stretch (or cut point) and tail across the panel width so
 *  the user can scrub frame-by-frame within a few seconds without zooming the
 *  main timeline. Follows the live playhead via tier-2 subscription (no
 *  per-frame React renders). */
export function RangeScrubber({ range }: { range: ChangedRange }) {
  const { t } = useTranslation()
  const comp = useProjectStore(s => s.summary?.compositions[range.composition_id])
  const durationUs = comp?.duration_us ?? 0
  const fpsNum = comp?.fps_num ?? 0
  const fpsDen = comp?.fps_den ?? 0
  const win = useMemo(() => scrubberWindow(range, durationUs), [range, durationUs])
  const frame = useAnchorFrame(range.composition_id)
  const trackRef = useRef<HTMLDivElement>(null)
  const needleRef = useRef<HTMLSpanElement>(null)
  const hoverRef = useRef<HTMLSpanElement>(null)
  const timeRef = useRef<HTMLSpanElement>(null)
  const [scrubbing, setScrubbing] = useState(false)
  const beginGesture = usePointerGesture()

  // Transient playhead updates: move the needle and update the left readout
  // directly on the DOM so 60fps playback never re-renders the Changes panel.
  // When the playhead sits outside this range's window, clamp a muted edge
  // indicator to the near end instead of moving the real playhead.
  useEffect(() => {
    const windowUs = win.stopUs - win.fromUs
    const startLabel = formatScrubTime(win.fromUs)
    return subscribeLocalPlayhead(range.composition_id, frame, (localUs) => {
      const needle = needleRef.current
      const time = timeRef.current
      const track = trackRef.current
      const inside = localUs !== null && localUs >= win.fromUs && localUs <= win.stopUs
      // The slider's value is the playhead, clamped to its window as the needle is.
      if (track && localUs !== null) {
        const now = Math.max(win.fromUs, Math.min(win.stopUs, localUs))
        track.setAttribute('aria-valuenow', String(now))
        track.setAttribute('aria-valuetext', formatScrubTime(now))
      }
      if (needle) {
        if (localUs === null) {
          needle.style.display = 'none'
          delete needle.dataset.clamped
        } else if (inside) {
          needle.style.display = ''
          needle.style.left = `${((localUs - win.fromUs) / windowUs) * 100}%`
          delete needle.dataset.clamped
        } else {
          needle.style.display = ''
          needle.style.left = localUs < win.fromUs ? '0%' : '100%'
          needle.dataset.clamped = localUs < win.fromUs ? 'before' : 'after'
        }
      }
      if (time) {
        if (inside) {
          time.textContent = formatScrubTime(localUs)
          time.dataset.live = 'true'
        } else {
          time.textContent = startLabel
          delete time.dataset.live
        }
      }
    })
  }, [range.composition_id, frame, win.fromUs, win.stopUs])

  const seekFromClientX = useCallback((clientX: number) => {
    const el = trackRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    const targetUs = Math.round(win.fromUs + ratio * (win.stopUs - win.fromUs))
    seekLocalUs(range.composition_id, targetUs)
  }, [range.composition_id, win.fromUs, win.stopUs])

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    if (hoverRef.current) hoverRef.current.style.display = 'none'
    setScrubbing(true)
    beginGesture(e.pointerId, {
      move: (ev) => seekFromClientX(ev.clientX),
      release: () => setScrubbing(false),
      cancel: () => setScrubbing(false),
    })
    seekFromClientX(e.clientX)
  }, [beginGesture, seekFromClientX])

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const hover = hoverRef.current
    const el = trackRef.current
    if (!hover || !el || scrubbing) return
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    hover.style.left = `${ratio * 100}%`
    hover.style.display = ''
  }, [scrubbing])

  const onPointerLeave = useCallback(() => {
    if (hoverRef.current) hoverRef.current.style.display = 'none'
  }, [])

  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    // The slider owns its arrows: the window's frame step for ArrowLeft/Right
    // would step the playhead a second time.
    e.preventDefault()
    e.stopPropagation()
    const stepUs = fpsNum > 0 && fpsDen > 0 ? Math.round((1_000_000 * fpsDen) / fpsNum) : 100_000
    const delta = (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? stepUs * 10 : stepUs)
    const now = playheadClockUs(range.composition_id)
    const cur = now >= win.fromUs && now <= win.stopUs ? now : range.t_start_us
    const next = Math.max(win.fromUs, Math.min(win.stopUs, cur + delta))
    seekLocalUs(range.composition_id, next)
  }, [fpsNum, fpsDen, range.composition_id, range.t_start_us, win.fromUs, win.stopUs])

  return (
    <div className="agent-range-scrubber" data-testid="range-scrubber" data-scrubbing={scrubbing || undefined}>
      <span ref={timeRef} className="agent-range-scrubber-time">{formatScrubTime(win.fromUs)}</span>
      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label={t('changes.range_bar.scrubber')}
        aria-valuemin={win.fromUs}
        aria-valuemax={win.stopUs}
        className="agent-range-scrubber-track"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
        onKeyDown={onKeyDown}
      >
        <span className="agent-range-scrubber-rail" aria-hidden="true">
          {win.cut ? (
            <span
              className={`agent-range-scrubber-cut class-${range.class}`}
              style={{ left: `${win.bandLeftPct}%` }}
            />
          ) : (
            <span
              className={`agent-range-scrubber-band class-${range.class}`}
              style={{ left: `${win.bandLeftPct}%`, width: `${win.bandWidthPct}%` }}
            />
          )}
        </span>
        <span ref={hoverRef} className="agent-range-scrubber-hover" style={{ display: 'none' }} aria-hidden="true" />
        <span ref={needleRef} className="agent-range-scrubber-needle" style={{ display: 'none' }} aria-hidden="true" />
      </div>
      <span className="agent-range-scrubber-time">{formatScrubTime(win.stopUs)}</span>
    </div>
  )
}
