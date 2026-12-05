import { useEffect, useId, useRef, useState } from "react";
import { NumberField } from "@base-ui/react/number-field";
import { useTranslation } from "react-i18next";
import { ChevronUpIcon, ChevronDownIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { FOCUS_GROUP_ATTR } from "../focus/focusRegion";
import { isInTransientWidget } from "../shortcuts/match";
import { AppIcon } from "@/components/AppIcon";

// While typing, auto-commit the value once the user pauses, so the change
// applies to the canvas without needing to blur. Enter / blur / step-end still
// commit immediately as a safeguard. 300ms — a bit
// longer than the 250ms slider debounce, since typing pauses run longer than
// scrub micro-pauses (avoids committing mid-number).
const NUMBER_COMMIT_DEBOUNCE_MS = 300;

export interface AppNumberFieldProps {
  /// `null` renders an empty field — for optional values (e.g. an unset
  /// custom bitrate). Required-value call sites just pass their number.
  value: number | null;
  /// Live value (every keystroke / arrow/stepper step). Drives the call site's
  /// local state.
  onValueChange: (value: number) => void;
  /// Fires once per edit, on blur / Enter / step-end so undo stays one entry
  /// per edit. Omit for live-commit call sites (they use onValueChange only).
  onCommit?: (value: number) => void;
  /// Fires (live) when the field is cleared to empty. Without it, an empty
  /// field is dropped so the call site keeps its last good number; with it,
  /// the call site can represent the unset state (e.g. bitrate → null).
  onClear?: () => void;
  min?: number;
  max?: number;
  step?: number;
  /// `Intl.NumberFormat` options for the displayed text. Param-bound call sites
  /// pass `paramNumberFormat(paramKey)`, which is what makes the field's text and
  /// the stored value agree — see the note on the default below.
  format?: Intl.NumberFormatOptions;
  disabled?: boolean;
  /// Left is the default (no class); pass "center" to center the value.
  align?: "center";
  /// Optional focus/blur passthrough. Call sites that keep a local-state mirror
  /// of `value` (e.g. font_size, speed) use these to gate their prop→local
  /// resync while the field is focused — otherwise a mid-typing debounced
  /// commit's round-trip can re-run the resync and clobber what's being typed.
  onFocus?: () => void;
  onBlur?: () => void;
  ariaLabel?: string;
  ariaDescribedBy?: string;
  className?: string;
  /// While the typed text lies outside `min`/`max`, say the range under the
  /// field. The value is clamped as always; on blur the text shows the clamped
  /// number and the note goes away.
  rangeHint?: boolean;
}

/// Whether typed text names a number outside the range. Text that is not a
/// plain number yet (empty, a lone `-`) is not out of range.
function typedOutOfRange(text: string, min?: number, max?: number): boolean {
  const trimmed = text.trim();
  const n = Number(trimmed);
  if (trimmed === "" || !Number.isFinite(n)) return false;
  return (min !== undefined && n < min) || (max !== undefined && n > max);
}

/// The one numeric input for every WeftCut form. Wraps Base UI NumberField:
/// type a value, use ↑/↓ arrow keys, or the hover-revealed +/- steppers.
/// (No drag-scrub: Base UI's ScrubArea needs Pointer Lock; it is simply not
/// wired up here. Could be added — keyboard arrows and the +/- steppers cover
/// the same edits.)
/// No ref forwarding: number fields aren't programmatically focused (unlike
/// the rename/timecode AppInput sites).
export function AppNumberField({
  value,
  onValueChange,
  onCommit,
  onClear,
  min,
  max,
  step,
  format,
  disabled,
  align,
  onFocus,
  onBlur,
  ariaLabel,
  ariaDescribedBy,
  className,
  rangeHint,
}: AppNumberFieldProps) {
  const { t } = useTranslation();
  const hintId = useId();
  const [outOfRange, setOutOfRange] = useState(false);
  const rangeText =
    min !== undefined && max !== undefined
      ? t("number_field.range", { min, max })
      : min !== undefined
        ? t("number_field.min_only", { min })
        : t("number_field.max_only", { max });
  const showHint = rangeHint === true && outOfRange && (min !== undefined || max !== undefined);
  // Debounced auto-commit plumbing. `slot` is a closure-stable timer slot;
  // `lastCommitted` tracks the value we last handed to onCommit so the
  // blur/Enter commit can't fire a duplicate of what the debounce just sent
  // (else one edit = two undo entries). The baseline is (re)captured on focus,
  // NOT synced from `value` — call sites like font_size mirror the typed value
  // into `value`, so a `value`-sync would make the debounce see its own typed
  // value and skip the commit. Re-capturing on focus also resets the baseline
  // across layer switches / external changes (each edit starts fresh).
  const slot = useRef<ReturnType<typeof setTimeout> | null>(null);
  /// The value the pending debounce in `slot` will commit.
  const pending = useRef<number | null>(null);
  const lastCommitted = useRef<number | null>(value);
  // Don't fire a debounced commit against a now-unmounted field.
  useEffect(() => () => { if (slot.current) clearTimeout(slot.current); }, []);

  const flushCommit = (next: number) => {
    if (slot.current) {
      clearTimeout(slot.current);
      slot.current = null;
    }
    if (next !== lastCommitted.current) {
      lastCommitted.current = next;
      onCommit?.(next);
    }
  };

  /// LANDMINE: Base UI's NumberField.Input lists Enter among its navigation
  /// keys and returns before committing, so `onValueCommitted` never sees it.
  /// Enter commits here instead, by sending the pending debounce's value now.
  /// Nothing pending means nothing was typed since the last commit, and
  /// committing the displayed text then would round a stored value to the
  /// field's format (see `format` below).
  const commitOnEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter" || e.defaultPrevented || e.nativeEvent.isComposing) return;
    if (slot.current && pending.current !== null) flushCommit(pending.current);
  };

  /// `Escape` = discard this edit (ADR 0041). Unlike `AppInput`, this widget
  /// needs no call-site cooperation: `lastCommitted` — captured on focus, not
  /// synced from `value` — IS the pre-edit snapshot, and restoring it makes
  /// the release blur's `onValueCommitted` hit `flushCommit`'s dedup guard, so
  /// cancelling can never log an undo entry.
  const cancelEdit = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    // Inside a dialog / menu, Escape belongs to the widget that owns it.
    if (isInTransientWidget(e.currentTarget)) return;
    e.preventDefault();
    setOutOfRange(false);
    if (slot.current) {
      clearTimeout(slot.current);
      slot.current = null;
    }
    const snapshot = lastCommitted.current;
    if (snapshot !== null) onValueChange(snapshot);
  };

  return (
    <NumberField.Root
      value={value}
      min={min}
      max={max}
      step={step}
      // Left to itself, Base UI formats through a bare `Intl.NumberFormat`, which
      // caps at 3 fraction digits AND groups thousands. Both hurt: the field
      // commits what it parses back, so Enter on an untouched field turned a
      // gesture's stored 10.373737373737374 into 10.374 and logged an undo entry
      // for an edit nobody made.
      //
      // Grouping is off for EVERY call site, not just the param-bound ones: not
      // one number this widget edits is a quantity a reader groups — pixels,
      // multipliers, dB, Mbps — and `1,920` for a composition width is simply
      // wrong. Param-bound sites additionally pass a fraction-digit cap derived
      // from the same precision table the mutation layer quantizes with, which is
      // what makes their round trip exact.
      format={{ useGrouping: false, ...format }}
      // Base UI mirrors the value into a hidden `<input type="number" min max
      // step>`. Inside a `<form>`, submit runs the browser's constraint
      // validation on it: a value off the step grid counted from `min` (5 with
      // min 0.5, step 1) blocks the submit, and Chromium anchors its bubble on
      // the hidden input at the form's top-left. An empty `form` attribute
      // gives that input no form owner; this field clamps on its own, says
      // the range itself (`rangeHint`), and no call site submits it by name.
      form=""
      disabled={disabled ?? false}
      onValueChange={(next) => {
        if (next === null) {
          onClear?.();
          return;
        }
        onValueChange(next);
        // Schedule a debounced commit only when the call site records commits.
        if (onCommit) {
          if (slot.current) clearTimeout(slot.current);
          pending.current = next;
          slot.current = setTimeout(() => flushCommit(next), NUMBER_COMMIT_DEBOUNCE_MS);
        }
      }}
      onValueCommitted={(next) => {
        // Blur / step-end: commit now (and cancel any pending debounce). Enter
        // never arrives here: `commitOnEnter`.
        if (next !== null) flushCommit(next);
      }}
      className={cn("app-number-field", className)}
    >
      {/* A focus group: the steppers below are satellites of this input, so a
          press on one must not read as "the user left the field" and commit. */}
      <NumberField.Group className="app-number-group" {...{ [FOCUS_GROUP_ATTR]: "" }}>
        <NumberField.Input
          aria-label={ariaLabel}
          aria-describedby={[ariaDescribedBy, showHint ? hintId : undefined].filter(Boolean).join(" ") || undefined}
          // Capture the committed baseline at edit-start for the dedup guard,
          // then notify the call site (focus-gated resync).
          onFocus={() => {
            lastCommitted.current = value;
            onFocus?.();
          }}
          onChange={(e) => {
            if (rangeHint) setOutOfRange(typedOutOfRange(e.currentTarget.value, min, max));
          }}
          onBlur={() => {
            setOutOfRange(false);
            onBlur?.();
          }}
          onKeyDown={(e) => {
            commitOnEnter(e);
            cancelEdit(e);
          }}
          className={cn("app-input", "app-number-input", align === "center" && "app-input--center")}
        />
        {/* Mouse-only affordance: hidden until hover (keyboard users change
            the value with arrow keys on the input). Not aria-hidden — the
            Increment/Decrement buttons keep their own button semantics. */}
        <div className="app-number-steppers">
          <NumberField.Increment className="app-number-step">
            <AppIcon icon={ChevronUpIcon} size="micro" />
          </NumberField.Increment>
          <NumberField.Decrement className="app-number-step">
            <AppIcon icon={ChevronDownIcon} size="micro" />
          </NumberField.Decrement>
        </div>
      </NumberField.Group>
      {showHint && (
        <small id={hintId} className="app-number-range-hint" aria-live="polite">
          {rangeText}
        </small>
      )}
    </NumberField.Root>
  );
}
