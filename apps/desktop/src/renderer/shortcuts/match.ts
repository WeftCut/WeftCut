import { isMac, modKeyHeld } from "@/platform";
import { chordIdentity, chordModifier, normaliseShiftedKey, parseChord, splitChord, type ParsedBinding } from "../../shared/chords";
export type { ParsedBinding };

export function parseBinding(spec: string): ParsedBinding {
  return parseChord(spec, isMac);
}

export function isCompositionKey(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229 || e.key === "Process" ||
    e.key === "AltGraph" || e.getModifierState?.("AltGraph") === true;
}

function eventKey(e: KeyboardEvent): string {
  // Option can turn a letter into a symbol or a dead key on macOS.
  if (isMac && e.altKey && /^Key[A-Z]$/.test(e.code) && !/^[a-z]$/i.test(e.key)) return e.code.slice(3);
  return normaliseShiftedKey(e.key, isMac, { meta: e.metaKey, shift: e.shiftKey, alt: e.altKey });
}

export function matchEvent(spec: ParsedBinding, e: KeyboardEvent): boolean {
  if (e.ctrlKey !== spec.ctrl || e.metaKey !== spec.meta ||
      e.shiftKey !== spec.shift || e.altKey !== spec.alt) return false;
  if (e.code === "Period" || e.code === "Comma" || e.code === "Backquote") {
    return e.code === spec.code;
  }
  return eventKey(e).toLowerCase() === spec.key.toLowerCase();
}

/// Whether the binding types nothing, so the dispatcher may run it while a text
/// field is focused: it has a modifier other than Shift ("just typing capital
/// A"), or it is a function key.
export function typesNothing(spec: ParsedBinding): boolean {
  return spec.ctrl || spec.meta || spec.alt || /^F\d+$/.test(spec.key);
}

/// Arrow keys read better as glyphs on every platform (VS Code, Premiere and
/// Resolve all render them this way), and named punctuation prints as the
/// character it types. Untranslated — keyboard labels are universal.
const UNIVERSAL_KEY_GLYPHS: Record<string, string> = {
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  Period: ".",
  Comma: ",",
  Backquote: "`",
  Plus: "+",
};

/// The named-key glyphs the macOS menu bar itself uses. Other named keys
/// (Home, End, F-keys) stay textual on every platform — macOS has glyphs for
/// some of them too (↖ ↘), but they're obscure enough to hurt more than help.
const MAC_KEY_GLYPHS: Record<string, string> = {
  ...UNIVERSAL_KEY_GLYPHS,
  Backspace: "⌫",
  Delete: "⌦",
  Enter: "↩",
  Escape: "⎋",
  Tab: "⇥",
};

function displayKey(k: string, mac: boolean): string {
  if (k === " " || k === "Space") return "Space";
  if (k.length === 1) return k.toUpperCase();
  return (mac ? MAC_KEY_GLYPHS[k] : UNIVERSAL_KEY_GLYPHS[k]) ?? k;
}

/// Display the binding in the platform's native shortcut convention —
/// `"Mod+Shift+S"` → `"Ctrl+Shift+S"` on Windows/Linux and the compact glyph
/// run `"⇧⌘S"` on macOS.
///
/// Modifier order is normalised to each platform's canon (macOS ⌃⌥⇧⌘,
/// elsewhere Ctrl+Alt+Shift+Win) regardless of how the spec spells it, the
/// same way the OS-native menus print chords. `mac` is a parameter for the
/// same reason `classifyOS` is a pure function — tests exercise both branches
/// without a DOM.
export function resolveAccelerator(spec: string, mac: boolean = isMac): string {
  const parts = splitChord(spec);
  if (parts.length === 0) return "";
  const mods = { ctrl: false, alt: false, shift: false, meta: false };
  const unknown: string[] = [];
  for (const raw of parts.slice(0, -1)) {
    const modifier = chordModifier(raw);
    // The one token whose meaning is platform-dependent; see the header.
    if (modifier === "mod") mods[mac ? "meta" : "ctrl"] = true;
    else if (modifier) mods[modifier] = true;
    // An unknown token is shown verbatim rather than dropped — a hint that
    // reads oddly beats one that quietly omits half the chord.
    else unknown.push(raw);
  }
  // Non-empty (guarded above), so the last element is defined.
  const key = displayKey(parts[parts.length - 1]!, mac);
  if (mac) {
    const run =
      (mods.ctrl ? "⌃" : "") +
      (mods.alt ? "⌥" : "") +
      (mods.shift ? "⇧" : "") +
      (mods.meta ? "⌘" : "") +
      key;
    return [...unknown, run].join("+");
  }
  return [
    ...(mods.ctrl ? ["Ctrl"] : []),
    ...(mods.alt ? ["Alt"] : []),
    ...(mods.shift ? ["Shift"] : []),
    ...(mods.meta ? ["Win"] : []),
    ...unknown,
    key,
  ].join("+");
}

/// Two bindings collide iff they parse to the exact same modifier
/// pattern + key. Used by the Keyboard panel's conflict guard.
export function bindingsEqual(a: string, b: string): boolean {
  try {
    return chordIdentity(a, isMac) === chordIdentity(b, isMac);
  } catch {
    return false;
  }
}

/// Render a `KeyboardEvent` in the same canonical form parseBinding
/// accepts. Used by the capture chip to turn a user keypress into a
/// binding string we can store + match.
export function eventToBinding(e: KeyboardEvent): string | null {
  // Refuse modifier-only presses — we need a real key to bind.
  if (
    isCompositionKey(e) || e.repeat ||
    e.key === "Control" ||
    e.key === "Shift" ||
    e.key === "Alt" ||
    e.key === "Meta" ||
    e.key === "OS"
  ) {
    return null;
  }
  const parts: string[] = [];
  if (e.ctrlKey && e.metaKey) {
    // Both Ctrl and Meta — extremely rare, encode literally.
    parts.push("Ctrl", "Cmd");
  } else if (modKeyHeld(e)) {
    parts.push("Mod");
  } else if (e.ctrlKey) {
    parts.push("Ctrl");
  } else if (e.metaKey) {
    parts.push("Cmd");
  }
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  const key = canonicaliseKey(eventKey(e), e.code);
  if (!key || key === "Dead" || key === "Unidentified") return null;
  parts.push(key);
  return parts.join("+");
}

function canonicaliseKey(k: string, code = ""): string {
  if (code === "Period" || code === "Comma" || code === "Backquote") {
    return code;
  }
  if (k === " ") return "Space";
  if (k.length === 1) return k.toUpperCase();
  return k;
}

/// True if the event is happening inside a text-editable element.
/// Bindings without a non-Shift modifier (and without an explicit
/// `fireWhenEditing` override) skip these events so the user can type
/// normally.
///
/// A type predicate so callers can narrow `document.activeElement` (typed
/// `Element | null`) and reach `blur()` / `closest()` without a cast — the
/// focus-region hook and the field widgets both do.
export function isEditableTarget(
  target: EventTarget | null,
): target is HTMLElement {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  ) {
    return true;
  }
  return target.isContentEditable;
}

/// Roles of open, transient widgets that own keyboard input while they're up:
/// a key pressed inside one (Space to activate a menu item, arrows to walk a
/// listbox, Enter on a dialog button) belongs to the widget, not to a global
/// transport shortcut. Deliberately excludes `menubar` — a *collapsed* menubar
/// trigger merely holding focus is exactly what `captureGlobal` must override.
const TRANSIENT_WIDGET_SELECTOR =
  '[role="menu"],[role="listbox"],[role="dialog"],[role="alertdialog"],[role="tree"],[role="grid"]';

/// Companion to `isEditableTarget`: the other half of "who owns this event".
/// Lives here rather than in the dispatcher because the field widgets need it
/// too — inside a dialog, `Escape` closes the dialog, so a field must not also
/// consume it to revert.
export function isInTransientWidget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.closest(TRANSIENT_WIDGET_SELECTOR) !== null;
}

/// Matches a key a focused control answers itself, outside the catalogue. Such
/// a key is in force only while that control has the keyboard, so it is neither
/// rebindable nor listed, and the control names it where it applies.
export function localKey(...bindings: string[]): (e: KeyboardEvent) => boolean {
  const parsed = bindings.map(parseBinding);
  return (e) => !e.defaultPrevented && !e.repeat && !isCompositionKey(e) &&
    parsed.some((key) => matchEvent(key, e));
}

/// Finishes what a multi-line text field holds, where Enter is a line break.
export const isSubmitKey = localKey("Ctrl+Enter", "Cmd+Enter");

/// How `isSubmitKey` is named to the user.
export const submitKeyLabel = (): string => resolveAccelerator("Mod+Enter");
