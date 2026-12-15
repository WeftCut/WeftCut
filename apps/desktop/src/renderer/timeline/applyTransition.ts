// The store-reading half of the argumentless "apply transition" surfaces:
// `findNearestCut` (transitions.ts) is the pure kernel, this module binds it
// to live state. The palette/menu command and the Transitions-panel cards
// both dispatch through `applyTransitionAtPlayhead`, so target semantics
// can never drift between outlets.
//
// Everything reads stores imperatively at call time, for the reason
// `canMoveSelectionToNewTrack` does: App does not subscribe to selection or
// playhead, so a value captured at build time would freeze.

import { addTransition, type TransitionDirection } from "../ipc";
import { logMutationFailure } from "../errors/tryMutate";
import { focusedPlayheadUs } from "../state/playheadProjection";
import { useCompositionAnchorStore } from "../state/compositionAnchorStore";
import {
  compositionOrRoot,
  currentOpenComposition,
  useProjectStore,
} from "../state/projectStore";
import {
  currentSelection,
  layerIdsOf,
  setTransitionSelection,
} from "../state/selectionStore";
import {
  buildTransitionKindArgs,
  defaultTransitionDurationUs,
  findNearestCut,
  hasEligibleCut,
  type CutGateComposition,
  type TransitionCut,
  type TransitionKindName,
} from "./transitions";

/// The cut an argumentless apply would hit right now, or null when no eligible
/// cut exists anywhere. Eligibility includes the duration these surfaces will
/// send — the default 1 s — so a pair too short for it is never offered. Null
/// is what `enabled` predicates gate on — prevention rather than refusal, per
/// the menus/toasts convention.
export function transitionTargetCut(): TransitionCut | null {
  const comp = currentOpenComposition();
  if (!comp) return null;
  // Projected: the cut is looked for among the editing target's own layers.
  return findNearestCut(
    comp,
    focusedPlayheadUs(),
    defaultTransitionDurationUs(comp.fps_num, comp.fps_den),
    layerIdsOf(currentSelection()),
  );
}

function hasDefaultCut(comp: CutGateComposition | null): boolean {
  return comp !== null && hasEligibleCut(comp, defaultTransitionDurationUs(comp.fps_num, comp.fps_den));
}

export function hasTransitionCut(): boolean {
  return hasDefaultCut(currentOpenComposition());
}

/// Availability depends on the composition alone. Playhead and selection
/// enter only when the command resolves its target.
export const useHasTransitionCut = (): boolean => {
  const focusedId = useCompositionAnchorStore((s) => s.focusedId);
  return useProjectStore((s) => hasDefaultCut(compositionOrRoot(s.summary, focusedId)));
};

/// Apply `kind` (+ `direction`) at the resolved target with the default
/// 1 s frame-snapped duration — no placement arg, so the add takes the
/// overlap default (the incoming layer moves left; ADR 0048). The eligibility
/// gate above prevents the duration-bound refusal; the ones state can still
/// spring (a moved layer linked to the outgoing one, locked, or landing on
/// another, a moved sibling crossing t = 0)
/// surface through the status log as structured refusals — never a silent
/// clamp or fallback.
///
/// On success the new transition is selected: these surfaces sit away from
/// the timeline, and with no toast by convention, the highlighted chip plus
/// the inspector flipping to the transition IS the feedback that names where
/// the apply landed.
export async function applyTransitionAtPlayhead(
  kind: TransitionKindName,
  direction: TransitionDirection | undefined,
  refresh: () => Promise<void> | void,
): Promise<void> {
  const comp = currentOpenComposition();
  if (!comp) return;
  const cut = transitionTargetCut();
  if (!cut) return;
  const args = buildTransitionKindArgs(kind, direction ?? null);
  try {
    const id = await addTransition({
      fromLayerId: cut.fromLayerId,
      toLayerId: cut.toLayerId,
      durationUs: defaultTransitionDurationUs(comp.fps_num, comp.fps_den),
      kind: args.kind,
      ...(args.direction !== undefined ? { direction: args.direction } : {}),
    });
    setTransitionSelection(id);
    await refresh();
  } catch (err) {
    logMutationFailure(err, "Add transition");
  }
}
