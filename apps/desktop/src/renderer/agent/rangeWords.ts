// The words of a changed range (ADR 0169) under the pointer: what plays
// differently there and how long, in a line short enough for a tooltip. A
// range is a fact about the film, so its words are the film's — more plays,
// less plays, something else plays, how many seconds — never which tool made
// it. They are not the entity's added / removed / modified: a range and the
// changes that make it are classed by the same comparison on two units, and
// often differ (a cut point is less film, made by trimming clips), so the
// range speaks of playback and the change's badge of the thing.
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

/** Range `r`'s line in its parts: `head`, what plays differently and how
 *  long, which a heading shows in the range's class hue; then its notes. */
export function rangeWords(r: ChangedRange, t: Translate): { head: string; notes: string[] } {
  const now = r.t_end_us - r.t_start_us, before = r.before_end_us - r.before_start_us
  let head: string
  if (r.gap) head = t(`changes.range.gap_${r.class === 'added' ? 'added' : 'removed'}`, { duration: seconds(Math.abs(now - before), t) })
  else if (r.class === 'removed') head = t(now <= 0 ? 'changes.range.cut' : 'changes.range.removed', { duration: seconds(before, t) })
  else if (r.class === 'added') head = t('changes.range.added', { duration: seconds(now, t) })
  // Nothing plays differently on its own: the stretch is one fact, its sync.
  else if (r.only === 'sync') head = t('changes.range.out_of_sync', { duration: seconds(now, t) })
  else if (before > 0 && before !== now) head = t('changes.range.modified_resized', { duration: seconds(now, t), before: seconds(before, t) })
  else head = t('changes.range.modified', { duration: seconds(now, t) })
  const notes: string[] = []
  if (r.sound_lag_us !== undefined) {
    const sound = r.sound_role ? t(`audio_roles.${r.sound_role}`, {}) : t('changes.range.sound', {})
    const key = r.sound_lag_us >= 0 ? 'changes.range.sound_later' : 'changes.range.sound_earlier'
    notes.push(t(key, { sound, lag: seconds(Math.abs(r.sound_lag_us), t) }))
  } else if (r.sync_offset_us !== undefined) {
    // Say who plays apart: picture and sound only when both are in it.
    const key = r.sync_between === undefined ? 'changes.range.sync' : `changes.range.sync_${r.sync_between}`
    notes.push(t(key, { offset: seconds(r.sync_offset_us, t) }))
  }
  else if (r.only === 'audio' || r.only === 'picture') notes.push(t(`changes.range.only_${r.only}`, {}))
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
