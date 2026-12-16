import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isMac } from "../platform";
import { chordOwner, isSystemChord } from "../../shared/shortcutPolicy";
import { ACTION_DEFS, isConfigurableAction, type ActionId } from "../shortcuts/defs";
import {
  isCompositionKey,
  eventToBinding,
  resolveAccelerator,
} from "../shortcuts/match";

interface CaptureProps {
  /// Effective binding map (defaults + overrides resolved) used for
  /// conflict detection. Passing this in keeps the chip dumb — it
  /// doesn't refetch on every keypress.
  effective: Record<ActionId, string[]>;
  /// The action the captured chord is being added to. We allow the
  /// user to "re-add" a chord they already own (no-op) so they don't
  /// see a misleading conflict against themselves.
  ownerId?: ActionId;
  onCommit: (binding: string) => void;
  onCancel: () => void;

}

/// Inline "press a key…" chip. Captures the next non-modifier
/// keypress, checks for conflicts, and either commits (no conflict —
/// or conflict only with the owner action itself) or surfaces a red
/// "bound to X — unset there first" message and dismisses on the
/// next click outside / Escape.
export function KeybindingCapture({
  effective,
  ownerId,
  onCommit,
  onCancel,
}: CaptureProps) {
  const { t } = useTranslation();
  const [conflict, setConflict] = useState<string | null>(null);
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const onCommitEvent = useEffectEvent(onCommit);
  const onCancelEvent = useEffectEvent(onCancel);

  // Focus the chip so screen readers + keyboard nav work; also makes
  // `:focus-visible` styling kick in.
  useEffect(() => {
    containerRef.current?.focus();
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      // Escape always cancels — this capture-phase window listener sees
      // the key before any bound shortcut, so it can't conflict with one.
      // stopPropagation: the same listener runs before the Settings
      // dialog's Escape-close; without it one Escape would cancel the
      // capture AND close the whole dialog.
      if (isCompositionKey(e) || e.repeat) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onCancelEvent();
        return;
      }
      const binding = eventToBinding(e);
      if (binding === null) return; // modifier-only press — keep waiting
      e.preventDefault();
      e.stopImmediatePropagation();

      // Conflict check against effective bindings. Re-adding a chord
      // the owner already has is a no-op rather than a conflict.
      if (ownerId && ACTION_DEFS[ownerId].system && !isSystemChord(binding, isMac)) {
        setConflict(t("keybindings.system_invalid"));
        return;
      }
      const ownerOfConflict = ownerId && chordOwner(effective, binding, ownerId, isMac);
      if (ownerOfConflict) {
        setConflict(
          t(
            isConfigurableAction(ownerOfConflict)
              ? "keybindings.conflict"
              : "keybindings.conflict_fixed",
            { action: t(ACTION_DEFS[ownerOfConflict].labelKey) },
          ),
        );
        return;
      }
      onCommitEvent(binding);
    }
    // `capture: true` so we beat any local input that might also listen,
    // and the global shortcut dispatcher, which runs on the bubble phase.
    window.addEventListener("keydown", onKey, { capture: true });
    return () =>
      window.removeEventListener("keydown", onKey, true);
  }, [effective, ownerId, t]);

  useEffect(() => {
    function onClick(e: MouseEvent) {
      if (!containerRef.current?.contains(e.target as Node)) onCancelEvent();
    }
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, []);

  if (conflict) {
    return (
      <span
        ref={containerRef}
        className="kbd-capture kbd-capture-conflict"
        tabIndex={-1}
      >
        {conflict}
      </span>
    );
  }

  return (
    <span
      ref={containerRef}
      className="kbd-capture kbd-capture-waiting"
      tabIndex={-1}
    >
      {t("keybindings.press_a_key")}
    </span>
  );
}

/// Helper: format a binding for display in a chip.
export function bindingLabel(binding: string): string {
  return resolveAccelerator(binding);
}
