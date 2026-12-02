// The keyframe-edit algorithms the MCP keyframe tools use MUST be the renderer's
// golden-tested module (src/renderer/keyframe/edits.ts) — never a reimplementation
// — so an agent's keyframe edit and the editor's are the same edit (same
// rationale as snap.ts re-exporting the wasm eval leaf). The MCP path injects
// the actor's idGen as `mkId`, so new keyframe ids come from the actor's own
// allocation order.
export {
  upsertKeyframe,
  removeKeyframe,
  retimeKeyframe,
  setSegmentEasing,
  setAuto,
  setTangent,
  setContinuity,
} from '../../renderer/keyframe/edits'
