// apps/desktop/src/main/state/reviewSeen.ts
// The changed ranges the user marked confirmed in the Changes tab (ADR 0195).
//
// A mark records what plays in the range when it is made, the way a tack
// records its range (`playbackComparison`), and holds while the range is
// still there and still plays that: an edit inside it, a change that widens
// it or a cut that takes more makes it unconfirmed again, and an undo of that
// edit makes it confirmed again. Derived from the marks and the project alone,
// never latched.
//
// Runtime state of one project opening, owned with the Review baseline: a
// new baseline (approve all, a re-pin, a reset) drops every mark, since each
// was made against the old one. Not in `Project`, not recorded, never undone.
import type { Project } from './model'
import type { ChangedRange } from '../../shared/review'
import { recordPlayback, matchesRange, type Playback } from './playbackComparison'

/** Marks kept per baseline; the oldest goes first past it. */
export const REVIEW_SEEN_CAPACITY = 500

interface Mark {
  playback: Playback
  /** Where the range was in the baseline: a cut that takes more keeps what
   *  plays at the cut point but not this. */
  before_start_us: number
  before_end_us: number
}

/** A range's span on the current side, as a recording names it: a point for
 *  a cut, which has no width now. */
const endOf = (r: ChangedRange): number | null => (r.t_end_us > r.t_start_us ? r.t_end_us : null)

export class ReviewSeen {
  private marks: Mark[] = []
  /** Moves on every mark and unmark, so a memo of the flagged ranges knows
   *  to flag again. */
  revision = 0

  /** History owns the baseline lifetime. Patching preferences or the media
   *  pool replaces snapshots within the same baseline. */
  clear(): void {
    this.marks = []
    this.revision += 1
  }

  set(p: Project, r: ChangedRange, seen: boolean): void {
    this.marks = this.marks.filter(m => !this.finds(p, m, r))
    if (seen) {
      this.marks.push({
        playback: recordPlayback(p, r.composition_id, r.t_start_us, endOf(r)),
        before_start_us: r.before_start_us,
        before_end_us: r.before_end_us,
      })
      if (this.marks.length > REVIEW_SEEN_CAPACITY) this.marks.shift()
    }
    this.revision += 1
  }

  /** `ranges`, computed against `p`, with `seen` on each a mark
   *  still finds playing as marked. The same array when none is. */
  flag(p: Project, ranges: readonly ChangedRange[]): readonly ChangedRange[] {
    if (this.marks.length === 0) return ranges
    let out: ChangedRange[] | null = null
    ranges.forEach((r, i) => {
      if (!this.marks.some(m => this.finds(p, m, r))) return
      out ??= [...ranges]
      out[i] = { ...r, seen: true }
    })
    return out ?? ranges
  }

  private finds(p: Project, m: Mark, r: ChangedRange): boolean {
    return m.before_start_us === r.before_start_us && m.before_end_us === r.before_end_us
      && matchesRange(p, m.playback, r.composition_id, r.t_start_us, endOf(r))
  }
}
