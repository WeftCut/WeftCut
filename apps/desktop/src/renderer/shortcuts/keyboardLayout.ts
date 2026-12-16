import { parseChord, type ParsedBinding } from "../../shared/chords";
import { ACTION_DEFS, ACTION_IDS, type ActionId } from "./defs";
import type { EffectiveBindings } from "../../shared/shortcutPolicy";

export type ModifierKey = "ctrl" | "meta" | "shift" | "alt";

export interface ModifierState {
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  alt: boolean;
}

export const EMPTY_MODS: ModifierState = {
  ctrl: false,
  meta: false,
  shift: false,
  alt: false,
};

export interface KeycapSpec {
  /// Stable id for DOM/selection. Matches the primary normalized `ParsedBinding.key`
  /// for regular keys, or `mod:<kind>:<side>` for modifier keys.
  id: string;
  /// Primary legend shown on the keycap.
  label: string;
  /// Optional secondary legend (e.g. "+" above "=").
  subLabel?: string;
  /// Width in quarter-unit grid columns (4 = 1 standard keycap) inside the main
  /// 60-column block, or 1–3 inside the 3-column nav/arrow cluster.
  span: number;
  /// Normalized `ParsedBinding.key` values this physical key owns.
  keys?: readonly string[];
  /// `KeyboardEvent.code` values that map to this keycap regardless of active
  /// Shift/Alt symbol translation.
  codes?: readonly string[];
  /// Modifier role when this keycap is a modifier toggle rather than a primary key.
  modifier?: ModifierKey;
  /// Blank grid slot used for TKL alignment (non-interactive).
  spacer?: true;
  /// Decorative key (e.g. Caps Lock) with no shortcut role.
  inert?: true;
}

export interface BoundEntry {
  actionId: ActionId;
  chord: string;
  parsed: ParsedBinding;
  keycapId: string | null;
}

const k = (
  id: string,
  label: string,
  codes: readonly string[],
  extra?: Partial<Omit<KeycapSpec, "id" | "label" | "codes">>,
): KeycapSpec => ({
  id,
  label,
  span: 4,
  keys: [id],
  codes,
  ...extra,
});

const spacer = (id: string, span: number): KeycapSpec => ({
  id,
  label: "",
  span,
  spacer: true,
});

/// 60 quarter-unit columns (15 standard key widths) per row.
export function buildMainKeyboardRows(mac: boolean): readonly (readonly KeycapSpec[])[] {
  const bottomRow: KeycapSpec[] = mac
    ? [
        { id: "mod:ctrl:l", label: "⌃", span: 5, modifier: "ctrl", codes: ["ControlLeft"] },
        { id: "mod:alt:l", label: "⌥", span: 5, modifier: "alt", codes: ["AltLeft"] },
        { id: "mod:meta:l", label: "⌘", span: 6, modifier: "meta", codes: ["MetaLeft"] },
        k(" ", "Space", ["Space"], { span: 28 }),
        { id: "mod:meta:r", label: "⌘", span: 6, modifier: "meta", codes: ["MetaRight"] },
        { id: "mod:alt:r", label: "⌥", span: 5, modifier: "alt", codes: ["AltRight"] },
        { id: "mod:ctrl:r", label: "⌃", span: 5, modifier: "ctrl", codes: ["ControlRight"] },
      ]
    : [
        { id: "mod:ctrl:l", label: "Ctrl", span: 6, modifier: "ctrl", codes: ["ControlLeft"] },
        { id: "mod:alt:l", label: "Alt", span: 6, modifier: "alt", codes: ["AltLeft"] },
        k(" ", "Space", ["Space"], { span: 36 }),
        { id: "mod:alt:r", label: "Alt", span: 6, modifier: "alt", codes: ["AltRight"] },
        { id: "mod:ctrl:r", label: "Ctrl", span: 6, modifier: "ctrl", codes: ["ControlRight"] },
      ];

  return [
    [
      { id: "inert:esc", label: "Esc", span: 4, inert: true },
      spacer("sp:f0", 4),
      k("F1", "F1", ["F1"]),
      k("F2", "F2", ["F2"]),
      k("F3", "F3", ["F3"]),
      k("F4", "F4", ["F4"]),
      spacer("sp:f1", 2),
      k("F5", "F5", ["F5"]),
      k("F6", "F6", ["F6"]),
      k("F7", "F7", ["F7"]),
      k("F8", "F8", ["F8"]),
      spacer("sp:f2", 2),
      k("F9", "F9", ["F9"]),
      k("F10", "F10", ["F10"]),
      k("F11", "F11", ["F11"]),
      k("F12", "F12", ["F12"]),
    ],
    [
      k("`", "`", ["Backquote"], { subLabel: "~" }),
      k("1", "1", ["Digit1", "Numpad1"]),
      k("2", "2", ["Digit2", "Numpad2"]),
      k("3", "3", ["Digit3", "Numpad3"]),
      k("4", "4", ["Digit4", "Numpad4"]),
      k("5", "5", ["Digit5", "Numpad5"]),
      k("6", "6", ["Digit6", "Numpad6"]),
      k("7", "7", ["Digit7", "Numpad7"]),
      k("8", "8", ["Digit8", "Numpad8"]),
      k("9", "9", ["Digit9", "Numpad9"]),
      k("0", "0", ["Digit0", "Numpad0"]),
      k("-", "-", ["Minus", "NumpadSubtract"]),
      k("=", "=", ["Equal", "NumpadAdd"], { subLabel: "+", keys: ["=", "+"] }),
      k("Backspace", mac ? "⌫" : "Bksp", ["Backspace"], { span: 8 }),
    ],
    [
      k("Tab", "Tab", ["Tab"], { span: 6 }),
      k("q", "Q", ["KeyQ"]),
      k("w", "W", ["KeyW"]),
      k("e", "E", ["KeyE"]),
      k("r", "R", ["KeyR"]),
      k("t", "T", ["KeyT"]),
      k("y", "Y", ["KeyY"]),
      k("u", "U", ["KeyU"]),
      k("i", "I", ["KeyI"]),
      k("o", "O", ["KeyO"]),
      k("p", "P", ["KeyP"]),
      k("[", "[", ["BracketLeft"]),
      k("]", "]", ["BracketRight"]),
      k("\\", "\\", ["Backslash"], { span: 6 }),
    ],
    [
      { id: "inert:caps", label: "Caps", span: 7, inert: true },
      k("a", "A", ["KeyA"]),
      k("s", "S", ["KeyS"]),
      k("d", "D", ["KeyD"]),
      k("f", "F", ["KeyF"]),
      k("g", "G", ["KeyG"]),
      k("h", "H", ["KeyH"]),
      k("j", "J", ["KeyJ"]),
      k("k", "K", ["KeyK"]),
      k("l", "L", ["KeyL"]),
      k(";", ";", ["Semicolon"]),
      k("'", "'", ["Quote"]),
      k("Enter", mac ? "↵" : "Enter", ["Enter", "NumpadEnter"], { span: 9 }),
    ],
    [
      { id: "mod:shift:l", label: mac ? "⇧" : "Shift", span: 9, modifier: "shift", codes: ["ShiftLeft"] },
      k("z", "Z", ["KeyZ"]),
      k("x", "X", ["KeyX"]),
      k("c", "C", ["KeyC"]),
      k("v", "V", ["KeyV"]),
      k("b", "B", ["KeyB"]),
      k("n", "N", ["KeyN"]),
      k("m", "M", ["KeyM"]),
      k(",", ",", ["Comma"], { subLabel: "<" }),
      k(".", ".", ["Period"], { subLabel: ">" }),
      k("/", "/", ["Slash"]),
      { id: "mod:shift:r", label: mac ? "⇧" : "Shift", span: 11, modifier: "shift", codes: ["ShiftRight"] },
    ],
    bottomRow,
  ];
}

/// 3-column navigation and arrow cluster paired beside the main ANSI block.
export const NAV_KEYBOARD_ROWS: readonly (readonly KeycapSpec[])[] = [
  [spacer("sp:n0", 3)],
  [
    k("Delete", "Del", ["Delete"], { span: 1 }),
    k("Home", "Home", ["Home"], { span: 1 }),
    k("PageUp", "PgUp", ["PageUp"], { span: 1 }),
  ],
  [
    spacer("sp:n2", 1),
    k("End", "End", ["End"], { span: 1 }),
    k("PageDown", "PgDn", ["PageDown"], { span: 1 }),
  ],
  [spacer("sp:n3", 3)],
  [
    spacer("sp:n4l", 1),
    k("ArrowUp", "↑", ["ArrowUp"], { span: 1 }),
    spacer("sp:n4r", 1),
  ],
  [
    k("ArrowLeft", "←", ["ArrowLeft"], { span: 1 }),
    k("ArrowDown", "↓", ["ArrowDown"], { span: 1 }),
    k("ArrowRight", "→", ["ArrowRight"], { span: 1 }),
  ],
];

export function modsEqual(a: ModifierState, b: ModifierState): boolean {
  return a.ctrl === b.ctrl && a.meta === b.meta && a.shift === b.shift && a.alt === b.alt;
}

export function hasAnyModifier(m: ModifierState): boolean {
  return m.ctrl || m.meta || m.shift || m.alt;
}

export function modsFromEvent(e: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "shiftKey" | "altKey">): ModifierState {
  return {
    ctrl: e.ctrlKey,
    meta: e.metaKey,
    shift: e.shiftKey,
    alt: e.altKey,
  };
}

export interface KeyboardLookup {
  mainRows: readonly (readonly KeycapSpec[])[];
  navRows: readonly (readonly KeycapSpec[])[];
  byKeycapId: Map<string, KeycapSpec>;
  byNormalizedKey: Map<string, KeycapSpec>;
  byCode: Map<string, KeycapSpec>;
}

export function createKeyboardLookup(mac: boolean): KeyboardLookup {
  const mainRows = buildMainKeyboardRows(mac);
  const byKeycapId = new Map<string, KeycapSpec>();
  const byNormalizedKey = new Map<string, KeycapSpec>();
  const byCode = new Map<string, KeycapSpec>();

  for (const row of [...mainRows, ...NAV_KEYBOARD_ROWS]) {
    for (const cap of row) {
      if (cap.spacer || cap.inert) continue;
      byKeycapId.set(cap.id, cap);
      if (cap.keys) {
        for (const key of cap.keys) byNormalizedKey.set(key.toLowerCase(), cap);
      }
      if (cap.codes) {
        for (const code of cap.codes) byCode.set(code, cap);
      }
    }
  }
  return { mainRows, navRows: NAV_KEYBOARD_ROWS, byKeycapId, byNormalizedKey, byCode };
}

export function resolveEventKeycap(lookup: KeyboardLookup, e: Pick<KeyboardEvent, "key" | "code">): KeycapSpec | null {
  if (e.code && lookup.byCode.has(e.code)) return lookup.byCode.get(e.code)!;
  const key = e.key === " " ? " " : e.key.length === 1 ? e.key.toLowerCase() : e.key;
  return lookup.byNormalizedKey.get(key.toLowerCase()) ?? null;
}

/// Flatten all currently-bound editor shortcuts (excluding widget-local editor
/// controls like inline text submit or color picker overlay keys so the main
/// keyboard map only illuminates shortcuts usable while editing).
export function collectBoundEntries(
  effective: EffectiveBindings,
  mac: boolean,
  lookup: KeyboardLookup,
): BoundEntry[] {
  const entries: BoundEntry[] = [];
  for (const actionId of ACTION_IDS) {
    if (ACTION_DEFS[actionId].widget) continue;
    for (const chord of effective[actionId]) {
      try {
        const parsed = parseChord(chord, mac);
        const cap = lookup.byNormalizedKey.get(parsed.key.toLowerCase());
        entries.push({ actionId, chord, parsed, keycapId: cap?.id ?? null });
      } catch {
        // Skip malformed custom chords defensively.
      }
    }
  }
  return entries;
}
