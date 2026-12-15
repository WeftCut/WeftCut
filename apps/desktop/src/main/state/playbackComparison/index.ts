// Review and tacks share one definition of playback. Slices, matching and
// source clocks stay private so callers cannot mix rules from different sides.
export { diffRanges, markStructure, placeRanges } from './ranges'
export { recordPlayback, replay, matchesRange, type Playback } from './anchors'
