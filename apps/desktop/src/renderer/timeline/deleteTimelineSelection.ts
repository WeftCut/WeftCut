import { deleteLayers, removeTransition, rippleDeleteGap, rippleDeleteLayers } from "../ipc";
import { hasKeyframeSelection } from "../keyframe/selectionStore";
import {
  clearLayerSelection, clearTransitionSelection, currentSelection, gapOf, layerIdsOf, transitionIdOf,
} from "../state/selectionStore";
import { logMutationFailure } from "../errors/tryMutate";
import { deleteSelectedKeyframes } from "./keyframeBatch";

/// Both commands act on the live selection. Only clips have a span that
/// distinguishes a lift from a ripple. The actor decides ripple eligibility
/// because the renderer's project mirror can lag behind edits.
export async function deleteTimelineSelection(ripple: boolean, settle: () => Promise<void>) {
  const selection = currentSelection();
  const transition = transitionIdOf(selection);
  if (transition !== null) {
    try {
      await removeTransition(transition);
      if (transitionIdOf(currentSelection()) === transition) clearTransitionSelection();
      await settle();
    } catch (error) {
      logMutationFailure(error, "Remove transition");
    }
    return;
  }
  if (hasKeyframeSelection()) {
    if (await deleteSelectedKeyframes()) await settle();
    return;
  }
  const gap = gapOf(selection);
  const layerIds = [...layerIdsOf(selection)];
  if (gap === null && layerIds.length === 0) return;
  try {
    if (gap !== null) {
      await rippleDeleteGap({ trackId: gap.trackId, startUs: gap.s, endUs: gap.e });
    } else if (ripple) {
      await rippleDeleteLayers(layerIds);
    } else {
      await deleteLayers(layerIds);
    }
    clearLayerSelection();
    await settle();
  } catch (error) {
    logMutationFailure(error, gap !== null ? "Close gap" : ripple ? "Ripple delete" : "Delete clips");
  }
}
