// The non-modal floating card (ADR 0191): it points at an anchor and follows
// it, leaves it once dragged, and never blocks the editor behind it. Dialogs
// that must hold the user use `AppDialog`.
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { autoUpdate, flip, offset, shift, useFloating, type Placement, type Rect, type ReferenceType } from "@floating-ui/react-dom";
import { useTranslation } from "react-i18next";
import { MagnetIcon, XIcon } from "lucide-react";
import { AppIcon } from "@/components/AppIcon";
import { AppTooltip, AppTooltipGroup } from "@/components/AppTooltip";
import { cn } from "@/lib/utils";

/// Pointer travel below which a press on the card is a click, not a drag: the
/// marquee's threshold (`useMarqueeAnchor.ts`), so every drag arms alike.
const DRAG_TRAVEL_PX = 3;
/// How far an arrow key moves a focused card, and with Shift.
const NUDGE_PX = 8;
const NUDGE_FAR_PX = 64;
/// Kept clear of the window's and the boundary's edges.
const EDGE_PX = 8;
const ANCHOR_GAP_PX = 6;

/// A press on these keeps its own meaning; only bare card surface drags.
const NO_DRAG =
  'button,a[href],input,textarea,select,[contenteditable="true"],[data-float-no-drag]';

const NUDGE: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

interface At {
  x: number;
  y: number;
}

/// Inside the window, whatever the card's size; a card larger than the window
/// keeps its top-left corner on screen.
function clampToWindow(at: At, width: number, height: number): At {
  return {
    x: Math.max(EDGE_PX, Math.min(window.innerWidth - width - EDGE_PX, at.x)),
    y: Math.max(EDGE_PX, Math.min(window.innerHeight - height - EDGE_PX, at.y)),
  };
}

/// Floating UI's tracking, plus the two moves it misses on a timeline anchor.
///
/// LANDMINE: the timeline's marks follow scroll through a scroll-driven
/// animation (`.timeline-follow-scroll-x`) whose scroller is not the anchor's
/// ancestor, so no scroll event reaches autoUpdate. Its layout-shift observer
/// sees those moves while the anchor is on screen, but once the anchor scrolls
/// fully out of view the observer goes quiet and never re-arms, leaving the card
/// stranded off screen. So every scroll anywhere re-places the card, one frame
/// later because the animation has not applied the new offset yet when the
/// scroll event fires. An anchor that re-lays itself through inline style (a
/// new range, a zoom) re-places it too. Polling every frame would also work,
/// but it forces a layout read per frame during playback.
export function followAnchor(reference: ReferenceType, floating: HTMLElement, update: () => void): () => void {
  const stop = autoUpdate(reference, floating, update, { layoutShift: true });
  let frame = 0;
  const onScroll = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(update);
  };
  document.addEventListener("scroll", onScroll, { capture: true, passive: true });
  const restyled = new MutationObserver(update);
  if (reference instanceof Element) restyled.observe(reference, { attributes: true, attributeFilter: ["style", "class"] });
  return () => {
    stop();
    cancelAnimationFrame(frame);
    document.removeEventListener("scroll", onScroll, { capture: true });
    restyled.disconnect();
  };
}

export interface AppFloatProps {
  title: ReactNode;
  /// What the card points at and follows. Null when nothing on screen stands
  /// for its subject (no timeline shows it): the card waits at the window's foot.
  anchor: Element | null;
  /// What a following card stays inside side to side: the panel holding the
  /// anchor, so a card whose anchor scrolled away waits at that panel's edge
  /// instead of over a neighbour. Top to bottom it keeps to the window, since a
  /// timeline panel is often shorter than the card. Defaults to the window.
  boundary?: Element | null | undefined;
  placement?: Placement | undefined;
  /// A new value puts a dragged card back on its anchor: its owner picked a
  /// new place for it.
  placeKey?: string | number | undefined;
  /// ✕, and Escape while focus is inside the card. Omit while the card must
  /// stay (a save in flight); it then has no ✕ and Escape passes through.
  onClose?: (() => void) | undefined;
  /// More header buttons, before ✕: `app-float-icon` buttons in tooltips.
  headerActions?: ReactNode;
  className?: string | undefined;
  "data-testid"?: string | undefined;
  children: ReactNode;
}

export function AppFloat({
  title,
  anchor,
  boundary,
  placement = "right-start",
  placeKey,
  onClose,
  headerActions,
  className,
  "data-testid": testId,
  children,
}: AppFloatProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement | null>(null);
  /// Where a dragged card sits, in window coordinates; null while it follows
  /// its anchor (or waits at the window's foot when it has none).
  const [detached, setDetached] = useState<At | null>(null);
  const drag = useRef<{ pointerId: number; fromX: number; fromY: number; left: number; top: number; moved: boolean } | null>(null);

  const following = detached === null && anchor !== null;
  // Read on each placement: the panel moves and resizes with the dock.
  const bounds = (): Rect | undefined => {
    if (!boundary) return undefined;
    const r = boundary.getBoundingClientRect();
    return { x: r.left, y: 0, width: r.width, height: window.innerHeight };
  };
  const { refs, floatingStyles, isPositioned } = useFloating({
    strategy: "fixed",
    placement,
    elements: { reference: following ? anchor : null },
    middleware: [
      offset(ANCHOR_GAP_PX),
      flip(() => ({ boundary: bounds(), padding: EDGE_PX })),
      shift(() => ({ boundary: bounds(), padding: EDGE_PX, crossAxis: true })),
    ],
    whileElementsMounted: followAnchor,
  });

  const setCard = (node: HTMLDivElement | null) => {
    cardRef.current = node;
    refs.setFloating(node);
  };

  // React's reset-on-prop pattern: a new place re-attaches in the same render.
  const [placedFor, setPlacedFor] = useState(placeKey);
  if (placedFor !== placeKey) {
    setPlacedFor(placeKey);
    setDetached(null);
  }

  // A card left at the window's edge comes back inside when the window shrinks.
  const isDetached = detached !== null;
  useEffect(() => {
    if (!isDetached) return;
    const onResize = () => {
      const card = cardRef.current;
      if (!card) return;
      setDetached((at) => (at === null ? at : clampToWindow(at, card.offsetWidth, card.offsetHeight)));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [isDetached]);

  // Focus goes back where it came from when the card leaves with it inside:
  // typing into a card and closing it returns the keyboard to the editor.
  // Read while rendering: by the first layout effect a child's `autoFocus`
  // already holds the focus.
  const [focusBefore] = useState(() => document.activeElement);
  useLayoutEffect(() => {
    const card = cardRef.current;
    return () => {
      const active = document.activeElement;
      const hadFocus = card !== null && (active === null || active === document.body || card.contains(active));
      if (hadFocus && focusBefore instanceof HTMLElement && focusBefore.isConnected) focusBefore.focus({ preventScroll: true });
    };
  }, [focusBefore]);

  const moveTo = (at: At) => {
    const card = cardRef.current;
    if (!card) return;
    setDetached(clampToWindow(at, card.offsetWidth, card.offsetHeight));
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as Element).closest(NO_DRAG)) return;
    const card = cardRef.current;
    if (!card) return;
    // No text selection and no focus change while dragging: a card picked up
    // mid-sentence keeps the caret where it was.
    e.preventDefault();
    const rect = card.getBoundingClientRect();
    drag.current = { pointerId: e.pointerId, fromX: e.clientX, fromY: e.clientY, left: rect.left, top: rect.top, moved: false };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d === null || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.fromX, dy = e.clientY - d.fromY;
    if (!d.moved && Math.hypot(dx, dy) < DRAG_TRAVEL_PX) return;
    d.moved = true;
    moveTo({ x: d.left + dx, y: d.top + dy });
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d === null || d.pointerId !== e.pointerId) return;
    drag.current = null;
    // The card takes the focus unless it already holds it: Escape and the
    // arrow keys act on the card the user just handled. A card picked up
    // mid-sentence keeps its caret.
    if (!d.moved || !holdsFocus()) takeFocus();
  };

  const holdsFocus = () => cardRef.current?.contains(document.activeElement) ?? false;
  const takeFocus = () => cardRef.current?.focus({ preventScroll: true });

  // The button that re-attaches goes with the detachment, so the focus it held
  // would fall to the page, out of Escape's reach.
  const reattach = () => {
    setDetached(null);
    takeFocus();
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.nativeEvent.isComposing) return;
    if (e.key === "Escape" && onClose) {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    const step = NUDGE[e.key];
    if (step && e.target === cardRef.current && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      const rect = cardRef.current.getBoundingClientRect();
      const by = e.shiftKey ? NUDGE_FAR_PX : NUDGE_PX;
      moveTo({ x: rect.left + step[0] * by, y: rect.top + step[1] * by });
    }
  };

  const style = detached !== null
    ? { left: detached.x, top: detached.y }
    : following
      ? { ...floatingStyles, visibility: isPositioned ? undefined : ("hidden" as const) }
      : undefined;

  return createPortal(
    <div
      ref={setCard}
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      tabIndex={-1}
      data-testid={testId}
      data-float={detached !== null ? "detached" : following ? "following" : "waiting"}
      className={cn("app-float", detached === null && !following ? "app-float-waiting" : null, className)}
      style={style}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => { drag.current = null; }}
      onKeyDown={onKeyDown}
    >
      <header className="app-float-header">
        <h2 id={titleId}>{title}</h2>
        <AppTooltipGroup>
          {detached !== null && anchor !== null && (
            <AppTooltip label={t("float.reattach")}>
              <button type="button" className="app-float-icon" onClick={reattach} aria-label={t("float.reattach")}>
                <AppIcon icon={MagnetIcon} size="body" aria-hidden />
              </button>
            </AppTooltip>
          )}
          {headerActions}
          {onClose && (
            <AppTooltip label={t("modal.close")}>
              <button type="button" className="app-float-icon" onClick={onClose} aria-label={t("modal.close")}>
                <AppIcon icon={XIcon} size="body" aria-hidden />
              </button>
            </AppTooltip>
          )}
        </AppTooltipGroup>
      </header>
      {children}
    </div>,
    document.body,
  );
}
