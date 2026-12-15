import { create } from "zustand";

/// Which ONE thing is being renamed inline — a layer block, a lane header, or a
/// Group clip's composition name.
///
/// One slot rather than a field per kind: the edits are the same gesture a few
/// pixels apart, and only one input can hold the caret, so a shape that could
/// hold several would let the second one strand the first's open field.
///
/// Lives in a store (not Timeline state) so both the double-click handler and
/// the matching context-menu "Rename" item can drive it without prop-drilling
/// the trigger through TrackLane / the header column. Atomic selectors only —
/// never select `editing` itself (feedback_zustand_composite_selector).
export type RenameTarget =
  | { kind: "layer" | "track"; id: string }
  // The name belongs to the composition. Only the placement that opened
  // the field owns its caret, even as other placements scroll into view.
  | { kind: "group"; id: string; layerId: string };

interface RenameState {
  editing: RenameTarget | null;
  begin: (target: RenameTarget) => void;
  end: () => void;
}

export const useRenameStore = create<RenameState>((set) => ({
  editing: null,
  begin: (target) => set({ editing: target }),
  end: () => set({ editing: null }),
}));

const editingLayer = (s: RenameState): string | null =>
  s.editing?.kind === "layer" ? s.editing.id : null;
const editingTrack = (s: RenameState): string | null =>
  s.editing?.kind === "track" ? s.editing.id : null;

export const useEditingLayerId = (): string | null =>
  useRenameStore(editingLayer);

export const useEditingTrackId = (): string | null =>
  useRenameStore(editingTrack);

export const beginLayerRename = (layerId: string): void =>
  useRenameStore.getState().begin({ kind: "layer", id: layerId });

export const beginTrackRename = (trackId: string): void =>
  useRenameStore.getState().begin({ kind: "track", id: trackId });

export const useEditingGroupId = (layerId: string): string | null =>
  useRenameStore(({ editing }) =>
    editing?.kind === "group" && editing.layerId === layerId ? editing.id : null,
  );

export const beginGroupRename = (compositionId: string, layerId: string): void =>
  useRenameStore.getState().begin({ kind: "group", id: compositionId, layerId });

export const endRename = (): void => useRenameStore.getState().end();
