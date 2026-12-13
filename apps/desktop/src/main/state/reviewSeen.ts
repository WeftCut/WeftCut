// apps/desktop/src/main/state/reviewSeen.ts
// The changed ranges the user marked confirmed in the Changes tab (ADR 0195).
//
// A mark records what plays in the range when it is made, the way a tack
// records its range (`agent/rangePlayback.ts`), and holds while the range is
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
import { recordPlayback, replay, type Playback } from '../agent/rangePlayback'
import { playsAsRecorded } from './contentSignature'

/** Marks kept per baseline; the oldest goes first past it. */
export const REVIEW_SEEN_CAPACITY = 500

interface Mark {
  playback: Playback
  /** Where the range was in the baseline: a cut that takes more keeps what
   *  plays at the cut point but not this. */
  before_start_us: number
  before_end_us: number
  /** Current length when marked: guards an empty stretch (gap or end-of-film
   *  cut) whose `covered` list has no layer to anchor its displacement. */
  duration_us: number
}

/** A range's span on the current side, as a recording names it: a point for
 *  a cut, which has no width now. */
const endOf = (r: ChangedRange): number | null => (r.t_end_us > r.t_start_us ? r.t_end_us : null)

export class ReviewSeen {
  private marks: Mark[] = []
  private base: Project | null = null
  /** Moves on every mark and unmark, so a memo of the flagged ranges knows
   *  to flag again. */
  revision = 0

  /** Mark range `r` of project `p` confirmed, or not. `base` is the baseline
   *  `r` was computed against. */
  set(base: Project, p: Project, r: ChangedRange, seen: boolean): void {
    this.hold(base)
    this.marks = this.marks.filter(m => !this.finds(p, m, r))
    if (seen) {
      this.marks.push({
        playback: recordPlayback(p, r.composition_id, r.t_start_us, endOf(r)),
        before_start_us: r.before_start_us,
        before_end_us: r.before_end_us,
        duration_us: Math.max(0, r.t_end_us - r.t_start_us),
      })
      if (this.marks.length > REVIEW_SEEN_CAPACITY) this.marks.shift()
    }
    this.revision += 1
  }

  /** `ranges`, computed between `base` and `p`, with `seen` on each a mark
   *  still finds playing as marked. The same array when none is. */
  flag(base: Project, p: Project, ranges: readonly ChangedRange[]): readonly ChangedRange[] {
    this.hold(base)
    if (this.marks.length === 0) return ranges
    let out: ChangedRange[] | null = null
    ranges.forEach((r, i) => {
      if (!this.marks.some(m => this.finds(p, m, r))) return
      out ??= [...ranges]
      out[i] = { ...r, seen: true }
    })
    return out ?? ranges
  }

  /** Drop the marks made against another baseline. */
  private hold(base: Project): void {
    if (base === this.base) return
    this.base = base
    if (this.marks.length > 0) { this.marks = []; this.revision += 1 }
  }

  /** Does mark `m` find range `r` in `p`: the marked content plays the same,
   *  exactly over `r`, which stands where the marked range stood in the
   *  baseline. */
  private finds(p: Project, m: Mark, r: ChangedRange): boolean {
    if (m.before_start_us !== r.before_start_us || m.before_end_us !== r.before_end_us) return false
    // A gap or an end-of-film cut covers no playing layer, so `replay` cannot
    // follow an earlier ripple. Same baseline bounds, same length, and still
    // playing nothing at `r.t_start_us` is the same confirmed range.
    if (m.playback.covered.length === 0) {
      const comp = p.compositions[r.composition_id]
      return comp !== undefined && m.playback.composition_id === r.composition_id
        && Math.max(0, r.t_end_us - r.t_start_us) === m.duration_us
        && playsAsRecorded(m.playback.recording, p, comp, r.t_start_us)
    }
    const at = replay(p, m.playback)
    return at !== null && at.same && at.composition_id === r.composition_id
      && at.t_us === r.t_start_us && (at.end_t_us ?? at.t_us) === r.t_end_us
  }
}
