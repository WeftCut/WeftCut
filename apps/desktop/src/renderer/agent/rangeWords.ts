// The words of a changed range (ADR 0169) under the pointer: what plays
// differently there and how long, in a line short enough for a tooltip. A
// range is a fact about the film, so its words are the film's, never which
// tool made it, and not the entity's added / removed / modified either: a
// range and the changes that make it are classed by one comparison on two
// units and often differ (a cut is less film, made by trimming clips).
//
// Two kinds of range read differently. One that changes the film's length
// says how much, verb first: "Cut 1.0 s", "Inserted 1.5 s". One in place
// says what now plays differently, then how long the stretch is: "Picture
// added · 1.5 s" — its seconds a span, not an amount, which a verb before
// them would make them read as.
import type { ChangedRange } from '../../shared/review'
import type { Translate } from './changeWords'

/** Seconds to one decimal: a tooltip measure, not a timecode. */
function seconds(us: number, t: Translate): string {
  return t('changes.range.seconds', { value: (Math.max(0, us) / 1_000_000).toFixed(1) })
}

/** One line for range `r`. */
export function rangeLine(r: ChangedRange, t: Translate): string {
  const { head, notes } = rangeWords(r, t)
  return [head, ...notes].join(' · ')
}

/** Range `r`'s line in its parts: `head`, what plays differently, which a
 *  heading shows in the range's class hue; then its notes, an in-place
 *  range's span first. */
export function rangeWords(r: ChangedRange, t: Translate): { head: string; notes: string[] } {
  const now = r.t_end_us - r.t_start_us, before = r.before_end_us - r.before_start_us
  // What plays differently in place: picture or sound when only one does.
  const what = t(`changes.range.what_${r.only === 'picture' || r.only === 'audio' ? r.only : 'content'}`, {})
  let head: string
  const notes: string[] = []
  let named = false
  if (r.gap) head = t(`changes.range.gap_${r.class === 'added' ? 'added' : 'removed'}`, { duration: seconds(Math.abs(now - before), t) })
  else if (r.class === 'removed' && now <= 0) head = t('changes.range.cut', { duration: seconds(before, t) })
  else if (r.class === 'added' && before <= 0) head = t('changes.range.inserted', { duration: seconds(now, t) })
  // Nothing plays differently on its own: the stretch is one fact, its sync.
  else if (r.only === 'sync') head = t('changes.range.out_of_sync', { duration: seconds(now, t) })
  else {
    head = t(`changes.range.${r.class}`, { what })
    named = true
    const span = r.class === 'removed' ? before : now
    notes.push(r.class === 'modified' && before > 0 && before !== now
      ? t('changes.range.resized', { before: seconds(before, t), duration: seconds(now, t) })
      : seconds(span, t))
  }
  if (r.sound_lag_us !== undefined) {
    const sound = r.sound_role ? t(`audio_roles.${r.sound_role}`, {}) : t('changes.range.sound', {})
    const key = r.sound_lag_us >= 0 ? 'changes.range.sound_later' : 'changes.range.sound_earlier'
    notes.push(t(key, { sound, lag: seconds(Math.abs(r.sound_lag_us), t) }))
  } else if (r.sync_offset_us !== undefined) {
    // Say who plays apart: picture and sound only when both are in it.
    const key = r.sync_between === undefined ? 'changes.range.sync' : `changes.range.sync_${r.sync_between}`
    notes.push(t(key, { offset: seconds(r.sync_offset_us, t) }))
  }
  else if (!named && (r.only === 'audio' || r.only === 'picture')) notes.push(t(`changes.range.only_${r.only}`, {}))
  if (r.source === 'user') notes.push(t('changes.range.user', {}))
  else if (r.includes_user) notes.push(t('changes.range.includes_user', {}))
  return { head, notes }
}

/** A length to watch: seconds to one decimal under a minute, `m:ss` from
 *  one, where a decimal stops being read. */
function watchLength(us: number, t: Translate): string {
  if (us < 60_000_000) return seconds(us, t)
  const s = Math.round(us / 1_000_000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** How many `ranges` there are and how long they run now, for the range
 *  bar. A cut point counts and adds no time; with nothing but cut points
 *  there is no length to tell. */
export function rangesTotal(ranges: readonly ChangedRange[], t: Translate): string {
  const count = ranges.length
  const us = ranges.reduce((sum, r) => sum + Math.max(0, r.t_end_us - r.t_start_us), 0)
  if (us === 0) return t('changes.range_bar.total_cuts', { count })
  return t('changes.range_bar.total', { count, duration: watchLength(us, t) })
}
