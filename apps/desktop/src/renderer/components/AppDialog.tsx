import { createContext, useContext, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { Dialog, DialogOverlay, DialogPortal } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { XIcon } from "lucide-react";
import { AppIcon } from "@/components/AppIcon";

interface AppDialogProps {
  /// Rendered as the <h2> inside <header> that the legacy panel CSS
  /// (`.settings-panel header h2` etc.) targets; Base UI wires it to the
  /// popup's aria-labelledby.
  title: ReactNode;
  /// Close callback for ✕ / Escape / backdrop click. Omit to make the
  /// dialog undismissable (export-in-progress): every close request is
  /// ignored until the caller re-renders with `onClose` set or unmounts.
  onClose?: (() => void) | undefined;
  /// Set false where a stray backdrop click would cost the user something they
  /// cannot easily get back: a long or hard-to-retype entry that lives only in
  /// the dialog, or a notice shown once. ✕ and Escape still close it. While an
  /// operation runs, drop `onClose` instead (`saving ? undefined : handler`).
  dismissOnPointerOutside?: boolean;
  /// Legacy panel skin: "settings-panel", "motif-picker", ...
  /// The popup carries only centering; the
  /// panel class owns size/background/border/shadow.
  panelClassName: string;
  /// Extra header controls between the title and ✕ (MotifPicker's
  /// new/import buttons).
  headerExtra?: ReactNode;
  /// What takes focus on opening. Omitted: the first tabbable element.
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
}
const DialogDepth = createContext(0);

/// The one modal wrapper for every WeftCut dialog. Base UI supplies the
/// portal, focus trap, Escape close, backdrop dismiss, and aria wiring.
/// Callers conditionally render the whole dialog (mount == open), so `open`
/// is always true here and closing happens by the parent unmounting us.
export function AppDialog({
  title,
  onClose,
  dismissOnPointerOutside = true,
  panelClassName,
  headerExtra,
  initialFocus,
  children,
}: AppDialogProps) {
  const { t } = useTranslation();
  const depth = useContext(DialogDepth);
  // Backdrop, then its popup one above; a dialog opened from a dialog takes
  // the next pair up (app.css §Stacking owns the numbers and the why).
  const layer = (above: number) => `calc(var(--layer-dialog) + ${depth * 2 + above})`;
  return (
    <DialogDepth.Provider value={depth + 1}>
    <Dialog
      open
      modal
      disablePointerDismissal={onClose === undefined || !dismissOnPointerOutside}
      onOpenChange={(open) => {
        // Undismissable dialogs (no onClose) ignore every close request —
        // Escape included — so `open` stays true until the caller unmounts.
        if (!open) onClose?.();
      }}
    >
      <DialogPortal>
        {/* Match the legacy flat rgba(0,0,0,0.5) backdrop (no blur). */}
        {/* Base UI omits nested backdrops by default. Each stacked app dialog
            needs its own blocker above its parent's popup. */}
        <DialogOverlay forceRender style={{ zIndex: layer(0) }} className="bg-black/50 supports-backdrop-filter:backdrop-blur-none" />
        <DialogPrimitive.Popup
          {...(initialFocus && { initialFocus })}
          style={{ zIndex: layer(1) }}
          className={cn(
            // LANDMINE: centred by layout, not by a -50% translate. A translate
            // can land between device pixels, where a scroller's clip and a
            // sticky header inside it round apart and the rows show between.
            "app-dialog fixed inset-0 z-50 m-auto h-fit outline-none",
            panelClassName,
          )}
        >
          <header>
            <DialogPrimitive.Title>{title}</DialogPrimitive.Title>
            {headerExtra}
            {onClose !== undefined && (
              <button
                type="button"
                className="settings-close"
                onClick={onClose}
                // Named for what it does to the dialog, not for the footer
                // button it duplicates: two controls sharing one accessible
                // name is what a screen reader reads twice.
                aria-label={t("modal.close")}
              >
                <AppIcon icon={XIcon} size="heading" aria-hidden />
              </button>
            )}
          </header>
          {children}
        </DialogPrimitive.Popup>
      </DialogPortal>
    </Dialog>
    </DialogDepth.Provider>
  );
}
