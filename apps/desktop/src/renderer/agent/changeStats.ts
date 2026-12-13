// The figures of the Changes tab's diff stat (ADR 0195): how many ranges of
// the timeline on screen are left to confirm, by class, the way a git diff
// stat reads. Pure — the stat is drawn by `ChangeStatsBar.tsx`, the ranges
// come from `reviewStore.ts`.
//
// A figure is a fact, never a sentence: `changeStats` decides which figures
// there are and their values, the component words and colours each `kind`.
// Adding one is a variant of `ChangeStat`, the input it needs on
// `ChangeStatsInput`, a line in `changeStats`, and a case in the component's
// switch (which fails to compile until it has one).
//
// The figures count what the list's range headings show, so each is one of
// them; confirming a range takes it off. Changes that make no range (they
// play the same) and other timelines' are not counted: there is nothing of
// theirs to watch here. The tab's badge counts every change.
import type { ChangeClass, ChangedRange } from '../../shared/review'

/** What the figures are read from. */
export interface ChangeStatsInput {
  /** The Review ranges of the timeline on screen. */
  ranges: readonly Pick<ChangedRange, 'class' | 'seen'>[]
  /** Unconfirmed ranges on other timelines: keeps the confirmed line honest
   *  when this timeline is clear but another still awaits review. */
  otherUnconfirmed?: number
}

/** One figure of the diff stat. */
export type ChangeStat =
  /** How many ranges of `class` are not confirmed yet. */
  | { kind: 'class'; class: ChangeClass; count: number }
  /** Every one of the `count` ranges on this timeline is confirmed. */
  | { kind: 'confirmed'; count: number; otherUnconfirmed?: number }

/** The class figures in diff-stat order: `+` added, `−` removed, `~` modified. */
const CLASS_ORDER: readonly ChangeClass[] = ['added', 'removed', 'modified']

/** The diff stat's figures, in display order: none without a range; one
 *  `confirmed` figure once all are; else each class figure, present even at
 *  zero, so the stat keeps one shape while ranges are confirmed. */
export function changeStats(input: ChangeStatsInput): ChangeStat[] {
  if (input.ranges.length === 0) return []
  const open = input.ranges.filter(r => r.seen === undefined)
  if (open.length === 0) {
    return [{ kind: 'confirmed', count: input.ranges.length, ...(input.otherUnconfirmed ? { otherUnconfirmed: input.otherUnconfirmed } : {}) }]
  }
  const counts = new Map<ChangeClass, number>(CLASS_ORDER.map(c => [c, 0]))
  for (const r of open) counts.set(r.class, (counts.get(r.class) ?? 0) + 1)
  return CLASS_ORDER.map(cls => ({ kind: 'class', class: cls, count: counts.get(cls) ?? 0 }))
}

/** A key unique among one stat's figures. */
export function changeStatKey(stat: ChangeStat): string {
  switch (stat.kind) {
    case 'class': return `class:${stat.class}`
    case 'confirmed': return 'confirmed'
  }
}
