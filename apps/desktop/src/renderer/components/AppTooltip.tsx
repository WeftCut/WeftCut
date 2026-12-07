import { cloneElement, type ReactElement, type ReactNode } from "react";
import { Tooltip } from "@base-ui/react/tooltip";

/// How long the pointer rests on a control before its tooltip opens. Short
/// enough to read a row of icons by sweeping it, long enough that a pointer on
/// its way somewhere else opens nothing.
const TOOLTIP_DELAY_MS = 250;
/// After a tooltip closes, how long the next one in the same group still
/// opens without waiting.
const TOOLTIP_SWEEP_MS = 600;

/// One group of controls that are read by sweeping the pointer along them (a
/// strip of icon buttons): the first tooltip waits, and moving on to a
/// neighbour while one is open shows the next at once. An `AppTooltip` outside
/// a group still works, with Base UI's own delay.
export function AppTooltipGroup({ children }: { children: ReactNode }) {
  return (
    <Tooltip.Provider delay={TOOLTIP_DELAY_MS} timeout={TOOLTIP_SWEEP_MS}>
      {children}
    </Tooltip.Provider>
  );
}

interface AppTooltipProps {
  /// What the control is or does. For an icon-only control this is also its
  /// accessible name, which stays the caller's to set (`aria-label`).
  /// `null` draws no tooltip: the control, or `render` with `children` in
  /// it, stands alone, for a state that has nothing to explain.
  label: string | null;
  /// The control's key binding, drawn as a key cap after the label.
  keyCap?: string | undefined;
  /// Which side of the control the tooltip opens on. Pick the side away from
  /// the neighbours it would otherwise cover; it flips to the opposite side
  /// when that one has no room.
  side?: "top" | "right" | "bottom" | "left";
  /// The control the tooltip is for.
  children: ReactNode;
  /// The element that takes the hover itself, in place of the box, with
  /// `children` as its content: for an element the box would displace, such
  /// as a list item that must stay its list's child or a badge placed over a
  /// thumbnail.
  render?: ReactElement | undefined;
  /// Keep the label's own line breaks (a reason under a hint); otherwise a
  /// break reads as a space.
  multiline?: boolean;
  "data-testid"?: string;
}

/// The tooltip for a control whose face does not say what it is: its label,
/// then its key. Use it instead of the native `title`, which waits about a
/// second, cannot be placed, and runs the key into the sentence; a control
/// that has this tooltip carries no `title`, or two would open.
///
/// The trigger is a box around the control, not the control: React delivers
/// no mouse events to a natively disabled button, and a disabled control is
/// the one whose tooltip has the most to say (what it is waiting for). The
/// events still bubble to the box, as focus does for the keyboard.
export function AppTooltip({
  label,
  keyCap,
  side = "top",
  children,
  render,
  multiline = false,
  "data-testid": testId,
}: AppTooltipProps) {
  if (label === null) return render ? cloneElement(render, undefined, children) : <>{children}</>;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={render ?? <span className="app-tooltip-trigger" />}>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Positioner side={side} sideOffset={6} className="app-popup-positioner">
          <Tooltip.Popup
            className={multiline ? "app-tooltip app-tooltip-multiline" : "app-tooltip"}
            data-testid={testId}
          >
            <span>{label}</span>
            {keyCap ? <kbd className="app-tooltip-key">{keyCap}</kbd> : null}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
