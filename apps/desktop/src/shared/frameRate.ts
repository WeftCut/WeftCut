/** Whether `num/den` has a frame grid to snap to. Takes `unknown` because a
 *  project file can be damaged or edited by hand. The grid math drops the
 *  fraction of each part, so a part below 1 would divide by zero there.
 *
 *  A fraction is allowed here and refused where a rate is set: projects saved
 *  with one must still open. */
export function hasFrameGrid(num: unknown, den: unknown): boolean {
  return typeof num === 'number' && typeof den === 'number' && num >= 1 && den >= 1
}

/** A rate as it may be set: both parts whole and above zero. */
export function isWholeRate(num: unknown, den: unknown): boolean {
  return hasFrameGrid(num, den) && Number.isInteger(num) && Number.isInteger(den)
}
