// The chord notation's modifier vocabulary — "Mod+Shift+S", "Alt+ArrowLeft".
//
// One home, because three places translate the same spellings into three
// different targets and a token added to only one of them fails silently:
//   • src/renderer/shortcuts/match.ts — `parseBinding` into KeyboardEvent flags,
//     `resolveAccelerator` into a display label;
//   • src/main/appMenu.ts — `toElectronAccelerator` into an Electron accelerator
//     (a spelling it doesn't know yields NO accelerator on the native item).
//
// `mod` stays canonical rather than resolving to ctrl/meta here: which one it
// means is a per-platform question, and Electron has its own token for it
// (`CommandOrControl`) that must not be pre-resolved.

/// Accepted spellings (lower-cased) → the canonical modifier they name.
export const CHORD_MODIFIERS = {
  mod: 'mod',
  ctrl: 'ctrl',
  control: 'ctrl',
  cmd: 'meta',
  meta: 'meta',
  command: 'meta',
  shift: 'shift',
  alt: 'alt',
  option: 'alt',
  opt: 'alt',
} as const

export type ChordModifier = (typeof CHORD_MODIFIERS)[keyof typeof CHORD_MODIFIERS]

/// The canonical modifier a token names, or undefined if the token is not a
/// modifier at all. Case-insensitive, like the notation.
export function chordModifier(token: string): ChordModifier | undefined {
  const key = token.toLowerCase()
  return Object.hasOwn(CHORD_MODIFIERS, key) ? CHORD_MODIFIERS[key as keyof typeof CHORD_MODIFIERS] : undefined
}

export function splitChord(spec: string): string[] {
  const text = spec.trim();
  if (!text) return [];
  if (text === "+") return ["+"];
  if (text.endsWith("++")) return [...text.slice(0, -2).split("+").map(p => p.trim()), "+"];
  return text.split("+").map(p => p.trim());
}

export interface ParsedBinding {
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  alt: boolean;
  /// Normalised — single letters lowercased, "Space" → " ", named keys
  /// kept verbatim (Delete, Backspace, Enter, Escape, Tab, ArrowLeft, F1).
  key: string;
  /// Set for named physical punctuation keys whose `event.key` changes while
  /// Shift is held (Period becomes `>`, Comma becomes `<`).
  code?: "Period" | "Comma" | "Backquote";
}

/// What Option types on a bracket key of the US macOS layout. Listed by
/// character, not by key position: another layout has a letter on those keys.
const MAC_OPTION_BRACKETS: Record<string, string> = { "“": "[", "”": "[", "‘": "]", "’": "]" };

/// The key a pressed or written character names when something other than the
/// key changed the character. Captured events and stored bindings both go
/// through here, so they agree on every spelling: Shift turns `[` into `{`, a
/// Chinese input method types `、` for `\`, and Electron on macOS can report
/// "=" for Command+Shift+Equal even on a US layout.
export function normaliseTypedKey(
  key: string, mac: boolean, mods: { meta: boolean; shift: boolean; alt: boolean },
): string {
  if (key === "、") return "\\";
  if (mods.shift && key === "{") return "[";
  if (mods.shift && key === "}") return "]";
  if (mac && mods.alt && MAC_OPTION_BRACKETS[key]) return MAC_OPTION_BRACKETS[key];
  return mac && mods.meta && mods.shift && key === "=" ? "+" : key;
}

export function parseChord(spec: string, isMac: boolean): ParsedBinding {
  const parts = splitChord(spec);
  if (!parts.length || parts.includes("")) throw new Error(`shortcuts: empty binding "${spec}"`);
  // Non-empty (guarded above), so the last element is defined.
  const last = parts[parts.length - 1]!;
  let ctrl = false;
  let meta = false;
  let shift = false;
  let alt = false;
  for (const raw of parts.slice(0, -1)) {
    switch (chordModifier(raw)) {
      // The one token whose meaning is platform-dependent; see the header.
      case "mod": if (isMac) meta = true; else ctrl = true; break;
      case "ctrl": ctrl = true; break;
      case "meta": meta = true; break;
      case "shift": shift = true; break;
      case "alt": alt = true; break;
      default:
        throw new Error(`shortcuts: unknown modifier "${raw}" in "${spec}"`);
    }
  }
  if (chordModifier(last) || ["Dead", "Unidentified", "Process", "AltGraph", "OS"].includes(last)) {
    throw new Error(`shortcuts: missing key in "${spec}"`);
  }
  const code = physicalPunctuationCode(last, shift);
  return {
    ctrl,
    meta,
    shift,
    alt,
    key: normaliseKey(code ?? normaliseTypedKey(last, isMac, { meta, shift, alt })),
    ...(code ? { code } : {}),
  };
}

function physicalPunctuationCode(
  key: string, shift: boolean,
): ParsedBinding["code"] | undefined {
  if (key === "Period" || key === "." || (shift && key === ">")) return "Period";
  if (key === "Comma" || key === "," || (shift && key === "<")) return "Comma";
  if (key === "Backquote" || key === "`" || (shift && key === "~")) return "Backquote";
  return undefined;
}

function normaliseKey(k: string): string {
  if (k === "Plus") return "+";
  if (k === "Space") return " ";
  if (k === "Period") return ".";
  if (k === "Comma") return ",";
  if (k === "Backquote") return "`";
  if (k.length === 1) return k.toLowerCase();
  return k;
}


export function chordIdentity(spec: string, mac: boolean): string {
  const { ctrl, meta, shift, alt, key } = parseChord(spec, mac);
  return [Number(ctrl), Number(meta), Number(shift), Number(alt), key.toLowerCase()].join("");
}

/// Each canonical modifier in Electron's spelling. The accepted SPELLINGS live
/// in shared/chords.ts, so a token added there reaches this converter too.
/// `mod` keeps Electron's own platform-dependent token rather than resolving.
const ELECTRON_MODIFIERS: Record<ChordModifier, string> = {
  mod: 'CommandOrControl',
  ctrl: 'Control',
  meta: 'Command',
  shift: 'Shift',
  alt: 'Alt',
}

/// Key names the two notations spell differently. Anything not here is either a
/// single character (passed through, upper-cased) or a function key.
const KEYS: Record<string, string> = {
  Space: 'Space',
  Plus: 'Plus',
  '+': 'Plus',
  Comma: ',',
  Period: '.',
  Backquote: '`',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  Escape: 'Esc',
  Enter: 'Return',
  Delete: 'Delete',
  Backspace: 'Backspace',
  Tab: 'Tab',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
}

/// Convert one catalogue chord ("Mod+Shift+S") to an Electron accelerator, or
/// null when it cannot be expressed. The two notations are close enough to look
/// interchangeable and are not — hence one converter with tests, rather than
/// string building at each call site.
///
/// Null, never a guess: an accelerator is a CLAIM on a chord in the menu bar,
/// and a wrong one would show the user a shortcut nothing dispatches.
export function toElectronAccelerator(chord: string, mac = true): string | null {
  const parts = splitChord(chord)
  if (parts.length === 0) return null
  const key = parts[parts.length - 1]!
  const out: string[] = []
  for (const raw of parts.slice(0, -1)) {
    const modifier = chordModifier(raw)
    if (!modifier) return null
    out.push(modifier === "meta" && !mac ? "Super" : ELECTRON_MODIFIERS[modifier])
  }
  const resolved = Object.hasOwn(KEYS, key) ? KEYS[key] : (key.length === 1 ? key.toUpperCase() : functionKey(key))
  if (!resolved) return null
  out.push(resolved)
  return out.join('+')
}

/// F1–F24, the one open-ended key family Electron accepts verbatim.
function functionKey(key: string): string | null {
  return /^F([1-9]|1\d|2[0-4])$/.test(key) ? key : null
}
