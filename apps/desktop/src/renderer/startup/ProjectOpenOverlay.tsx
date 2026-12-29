// Full-screen transition overlay for slow project opens and the editor's first
// hydration frame. Uses only compositor-thread properties (transform + opacity)
// on top of the cached static icon so mounting Dockview and PixiJS underneath
// neither stutters the sheen nor competes for main-thread paint or GPU blur.
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import {
  PROJECT_OPEN_OVERLAY_DELAY_MS,
  PROJECT_OPEN_OVERLAY_EXIT_DURATION_MS,
  PROJECT_OPEN_OVERLAY_MIN_VISIBLE_MS,
} from "../../shared/tuning";
import { useProjectOpenOverlayStore } from "./projectOpenOverlayStore";
import { usePromptHold } from "../prompts/promptQueue";

interface Props {
  /** True while the launch splash covers the window, so the two never stack. */
  suppressed?: boolean;
}

type VisualState = "hidden" | "blocking" | "visible" | "exiting";

const REDUCED_MOTION_EXIT_DURATION_MS = 100;

/** The icon's painted W path (`public/icons/icon.svg`), used as a CSS mask so
 *  the pure-transform sheen sweeps strictly inside the ribbon without inline
 *  SVG stroke-dashoffset repainting. */
const W_RIBBON_PATH =
  "M200.117 167.417L151.477 239.378C149.409 242.438 144.851 242.276 143.004 239.078L95.331 156.5C92.6515 151.859 87.6995 149 82.3404 149H10.0005C4.47764 149 0.000488281 153.477 0.000488281 159V183C0.000488281 188.523 4.47764 193 10.0005 193H57.3059C62.6835 193 67.6496 195.879 70.3222 200.545L124.679 295.455C127.352 300.121 132.318 303 137.696 303H154.024C159.011 303 163.672 300.522 166.461 296.387L220.001 217L273.541 296.387C276.329 300.522 280.99 303 285.977 303H302.306C307.683 303 312.649 300.121 315.322 295.455L369.679 200.545C372.352 195.879 377.318 193 382.696 193H430C435.523 193 440 188.523 440 183V159C440 153.477 435.523 149 430 149L357.661 149C352.302 149 347.35 151.859 344.671 156.5L296.997 239.078C295.151 242.276 290.593 242.438 288.525 239.378L239.885 167.417C230.368 153.337 209.634 153.337 200.117 167.417Z";

const W_MASK_URL = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 440 440"><path d="${W_RIBBON_PATH}" fill="white"/></svg>`,
)}")`;

const SHEEN_MASK_STYLE: CSSProperties = {
  WebkitMaskImage: W_MASK_URL,
  maskImage: W_MASK_URL,
};

export function ProjectOpenOverlay({ suppressed = false }: Props) {
  const { t } = useTranslation();
  const phase = useProjectOpenOverlayStore((s) => s.phase);
  const projectName = useProjectOpenOverlayStore((s) => s.projectName);
  const active = phase !== "idle" && !suppressed;

  const [reduceMotion] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const [visual, setVisual] = useState<VisualState>("hidden");
  // Retained across the exit fade so the project name does not vanish before
  // opacity reaches 0 when the store resets to idle.
  const [shownName, setShownName] = useState<string | null>(null);
  const shownAtRef = useRef<number>(0);

  useEffect(() => {
    if (active) setShownName(projectName);
  }, [active, projectName]);

  useEffect(() => {
    if (suppressed) {
      if (visual !== "hidden") setVisual("hidden");
      return;
    }

    if (active) {
      if (visual === "hidden") {
        setVisual("blocking");
        return;
      }
      if (visual === "blocking") {
        const timer = window.setTimeout(() => {
          shownAtRef.current = Date.now();
          setVisual("visible");
        }, PROJECT_OPEN_OVERLAY_DELAY_MS);
        return () => window.clearTimeout(timer);
      }
      if (visual === "exiting") {
        shownAtRef.current = Date.now();
        setVisual("visible");
      }
      return;
    }

    if (visual === "blocking") {
      setVisual("hidden");
      return;
    }
    if (visual === "visible") {
      const remaining = Math.max(
        0,
        PROJECT_OPEN_OVERLAY_MIN_VISIBLE_MS - (Date.now() - shownAtRef.current),
      );
      if (remaining === 0) {
        setVisual("exiting");
        return;
      }
      const timer = window.setTimeout(() => setVisual("exiting"), remaining);
      return () => window.clearTimeout(timer);
    }
    if (visual === "exiting") {
      const exitMs = reduceMotion
        ? REDUCED_MOTION_EXIT_DURATION_MS
        : PROJECT_OPEN_OVERLAY_EXIT_DURATION_MS;
      const timer = window.setTimeout(() => setVisual("hidden"), exitMs);
      return () => window.clearTimeout(timer);
    }
  }, [active, suppressed, visual, reduceMotion]);

  // The app's own dialogs wait for the project they ask about to be on screen.
  usePromptHold(visual !== "hidden");

  if (visual === "hidden") return null;

  const visible = visual === "visible";

  return (
    <div
      className={`project-open-overlay project-open-overlay-${visual}`}
      data-drag-region
      role="status"
      aria-live="polite"
      aria-busy={active}
      aria-hidden={!visible}
    >
      {visual !== "blocking" && (
        <div className="project-open-stage">
          <div className="project-open-mark" aria-hidden="true">
            <img
              className="project-open-mark-img"
              src="./icons/icon.svg"
              alt=""
              width={44}
              height={44}
              draggable={false}
            />
            <div className="project-open-mark-sheen-clip" style={SHEEN_MASK_STYLE}>
              <div className="project-open-mark-sheen-beam" />
            </div>
          </div>
          <div className="project-open-copy">
            {shownName && (
              <span className="project-open-name">{shownName}</span>
            )}
            <span className="project-open-status">
              <span className="project-open-dot" aria-hidden="true" />
              <span>{t("startup.opening_project")}</span>
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
