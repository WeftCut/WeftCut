import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { Pipette } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { pickColor } from "../colorpick/pickColor";
import { regionRootOf } from "../focus/focusRegion";
import type { Rgba } from "../ipc";
import { AppIcon } from "@/components/AppIcon";
import { alphaOf, normalizeHex, recolor, rgbOf, withAlpha } from "../lib/hsv";
import { ColorPicker } from "./ColorPicker";
import { AppPopoverPositioner } from "./PopupPositioner";

/// The `Rgba` ↔ hex bridge every caller of this field needs, kept beside the
/// field because the hex string IS its value contract.
export function rgbaToHex(c: Rgba): string {
  return withAlpha(`#${[c.r, c.g, c.b].map((n) => n.toString(16).padStart(2, "0")).join("")}`, c.a);
}

/// A malformed hex reads as white rather than throwing: a layer that briefly
/// looks wrong beats a render that crashes.
export function hexToRgba(hex: string): Rgba {
  const own = normalizeHex(hex) ?? WHITE;
  const n = parseInt(rgbOf(own).slice(1), 16);
  return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff, a: alphaOf(own) };
}

const WHITE = "#ffffff";

export interface AppColorFieldProps {
  /// The committed colour, in any hex form. Callbacks always get `#rrggbb`, or
  /// `#rrggbbaa` where the colour is not opaque.
  value: string;
  /// The edit is over: once per opened picker or eyedropper pick, and only when
  /// the colour changed. The field keeps showing the pick until the returned
  /// promise settles, so a commit that resolves with the refreshed project
  /// never shows the old colour in between.
  onCommit: (hex: string) => void | Promise<unknown>;
  /// The colour under the user's hand while the picker is open; null when the
  /// edit is over, kept or not. For showing it without recording it.
  onPreview?: (hex: string | null) => void;
  disabled?: boolean;
  /// For a colour whose store has no alpha: the picker offers none.
  opaque?: boolean;
  ariaLabel?: string;
  className?: string;
  /// One-click eyedropper next to the swatch (default on). Opt out where the
  /// extra 24px cannot fit; the picker has its own.
  withEyeDropper?: boolean;
  /// For a field mounted for one edit: it starts open and calls this when that
  /// edit is over, which an eyedropper pick puts after the picker has closed.
  onDone?: () => void;
}

/// One colour edit: a draft that is previewed on every change, then committed
/// once or dropped.
function useColorDraft({
  value,
  onCommit,
  onPreview,
}: {
  value: string;
  onCommit: AppColorFieldProps["onCommit"];
  onPreview: AppColorFieldProps["onPreview"] | undefined;
}) {
  const latest = useRef({ value, onCommit, onPreview });
  useLayoutEffect(() => {
    latest.current = { value, onCommit, onPreview };
  });
  const [draft, setDraft] = useState<string | null>(null);
  /// The same draft for handlers that change and finish it within one event.
  const held = useRef<string | null>(null);
  const committing = useRef(false);
  /// The callback that showed the preview also clears it: by then the field's
  /// own may name other layers.
  const previewing = useRef(onPreview);

  const hold = (hex: string | null) => {
    committing.current = false;
    held.current = hex;
    setDraft(hex);
    if (hex !== null) previewing.current = latest.current.onPreview;
    previewing.current?.(hex);
  };
  const cancel = () => {
    if (held.current !== null && !committing.current) hold(null);
  };
  const commit = () => {
    const hex = held.current;
    if (hex === null || committing.current) return;
    if (hex === latest.current.value) {
      hold(null);
      return;
    }
    const { onCommit: send } = latest.current;
    committing.current = true;
    void Promise.resolve(send(hex)).finally(() => {
      // A new edit started on top of this commit owns the draft now.
      if (committing.current && held.current === hex) hold(null);
    });
  };

  // A field that goes away mid-edit drops it; a commit already sent clears its
  // own preview when it settles.
  const drop = useRef(cancel);
  useEffect(() => {
    const onUnmount = drop.current;
    return () => onUnmount();
  }, []);

  return { shown: draft ?? value, change: hold, commit, cancel, drop };
}

const nextPaint = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );

/// The one colour control for every WeftCut form: a swatch that opens the
/// picker, and an eyedropper. Press outside, Enter or a second press on the
/// swatch keeps the colour; Escape restores it. Either way one edit is at most
/// one commit, so it is one undo step.
///
/// The edit belongs to the mounted field: give it a `key` where one instance
/// would otherwise move on to another layer.
export function AppColorField({
  value,
  onCommit,
  onPreview,
  disabled = false,
  opaque = false,
  ariaLabel,
  className,
  withEyeDropper = true,
  onDone,
}: AppColorFieldProps) {
  const { t } = useTranslation();
  const own = normalizeHex(value) ?? WHITE;
  const { shown, change, commit, cancel, drop } = useColorDraft({
    value: opaque ? rgbOf(own) : own,
    onCommit,
    onPreview,
  });
  const [open, setOpen] = useState(onDone !== undefined);
  const trigger = useRef<HTMLButtonElement>(null);
  const returnToSwatch = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /// ADR 0041: a keyboard edit ends back on the swatch, a pointer edit hands
  /// the keyboard to the Panel, and a press outside has already put focus where
  /// it landed. A field that is about to go has no swatch to end on.
  const close = (by: "key" | "press" | "outside") => {
    returnToSwatch.current = by === "key" && !onDone;
    setOpen(false);
    if (by !== "outside" && !returnToSwatch.current) regionRootOf(trigger.current)?.focus({ preventScroll: true });
  };

  // Locked, or the playhead left the clip, under an open picker.
  if (disabled && open) setOpen(false);
  useEffect(() => {
    if (disabled) drop.current();
  }, [disabled, drop]);

  const pick = async () => {
    if (open) {
      close("press");
      // The pick samples a frozen picture of the window; the picker must be
      // off it first.
      await nextPaint();
    }
    const result = await pickColor().catch((e: unknown) => {
      console.warn("colorpick:", e);
      return null;
    });
    if (!mounted.current) return;
    if (result) change(recolor(shown, result.hex));
    commit();
    onDone?.();
  };
  const eyeDropper = (
    <button
      type="button"
      className="app-color-pick"
      disabled={disabled}
      aria-label={t("colorpick.pick")}
      onClick={() => void pick()}
    >
      <AppIcon icon={Pipette} size="body" />
    </button>
  );

  const picker = (
    <Popover.Root
      open={open}
      // LANDMINE: the default closes on `click`, after the press has already
      // selected another layer or started a drag, and the commit would come too
      // late for the layer it belongs to. This mode closes on `pointerdown`,
      // ahead of every gesture handler. Without a `Popover.Close` inside, it
      // traps nothing: the press still reaches what it hit.
      modal="trap-focus"
      onOpenChange={(next, { reason }) => {
        if (next) {
          setOpen(true);
          return;
        }
        if (reason === "escape-key") cancel();
        else commit();
        close(reason === "escape-key" ? "key" : reason === "trigger-press" ? "press" : "outside");
        onDone?.();
      }}
    >
      <Popover.Trigger
        ref={trigger}
        className={cn("app-color-swatch", className)}
        disabled={disabled}
        aria-label={ariaLabel}
        title={shown}
      >
        <span className="app-color-swatch-fill" style={{ color: shown }} />
      </Popover.Trigger>
      <Popover.Portal>
        <AppPopoverPositioner align="start" sideOffset={4} className="app-popup-positioner">
          <Popover.Popup
            className="app-menu-list app-color-popup"
            aria-label={ariaLabel}
            // LANDMINE: never return a Panel root here. It is not tabbable, so
            // Base UI would focus the Panel's first field instead.
            finalFocus={() => (returnToSwatch.current ? trigger.current : false)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.target instanceof HTMLButtonElement) return;
              e.preventDefault();
              commit();
              close("key");
              onDone?.();
            }}
          >
            <ColorPicker value={shown} opaque={opaque} onChange={change} actions={eyeDropper} />
          </Popover.Popup>
        </AppPopoverPositioner>
      </Popover.Portal>
    </Popover.Root>
  );
  if (!withEyeDropper) return picker;
  return (
    <span className="app-color-field">
      {picker}
      {eyeDropper}
    </span>
  );
}
