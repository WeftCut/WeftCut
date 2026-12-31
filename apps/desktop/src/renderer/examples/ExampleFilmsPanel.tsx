// The start screen's Examples tab (ADR 0204): the example films as rows built
// like Recent's, beside a monitor showing the film under the pointer. Pointing
// only changes the picture; a click opens that film's dialog.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { EXAMPLE_FILMS, type ExampleFilm, type ExampleFilmKey } from "./exampleFilms";
import { showExampleProjects, useExampleStatuses } from "./exampleProjectsStore";
import type { ExampleStatus } from "../ipc";

/// How long each preview frame holds while a film plays in the monitor.
const FRAME_MS = 420;

type Progress = { kind: "step"; step: number } | { kind: "done" };

/// Where the user's materials copy stands: on a step, or closed at the last
/// one, which hands the cut to the agent. A walkthrough closed before its
/// last step reads as none: the user said they do not want it.
function progressOf(film: ExampleFilm, statuses: ExampleStatus[] | null): Progress | null {
  const status = statuses?.find((s) => s.id === film.materials);
  const walkthrough = status?.folder != null ? status.walkthrough : null;
  if (!walkthrough) return null;
  if (!walkthrough.closed) return { kind: "step", step: walkthrough.step + 1 };
  return walkthrough.step >= film.walkthroughSteps - 1 ? { kind: "done" } : null;
}

interface Props {
  /// Rows shown before the list scrolls; the header's Show all lifts it.
  collapsedCount: number;
  expanded: boolean;
  disabled?: boolean;
}

export function ExampleFilmsPanel({ collapsedCount, expanded, disabled }: Props) {
  const { t } = useTranslation();
  const statuses = useExampleStatuses();
  // The film the pointer or the keyboard is on; none at rest, so nothing
  // looks chosen before the user points at it.
  const [pointed, setPointed] = useState<ExampleFilmKey | null>(null);
  const films = expanded ? EXAMPLE_FILMS : EXAMPLE_FILMS.slice(0, collapsedCount);
  const shown = EXAMPLE_FILMS.find((f) => f.key === pointed) ?? EXAMPLE_FILMS[0];
  const lone = EXAMPLE_FILMS.length === 1 ? EXAMPLE_FILMS[0] : null;

  // Warm the frames, so the first hover plays instead of flashing blanks.
  useEffect(() => {
    for (const film of EXAMPLE_FILMS) for (const src of film.frames) new Image().src = src;
  }, []);

  if (!shown) return null;
  const point = (key: ExampleFilmKey | null) => () => setPointed(key);
  return (
    <div className="startup-examples">
      <div className="startup-examples-list">
        <ul className="startup-recent-list" data-expanded={expanded || undefined}>
          {films.map((film) => {
            const progress = progressOf(film, statuses);
            return (
              <li key={film.key} onMouseEnter={point(film.key)} onMouseLeave={point(null)}>
                <button
                  type="button"
                  className="startup-recent-item"
                  onClick={() => showExampleProjects(film.key)}
                  onFocus={point(film.key)}
                  onBlur={point(null)}
                  disabled={disabled}
                >
                  <span className="startup-recent-name">{film.title}</span>
                  <span className="startup-recent-meta">
                    {progress === null
                      ? film.duration
                      : progress.kind === "done"
                        ? t("examples.row_done")
                        : t("examples.row_step", { step: progress.step, steps: film.walkthroughSteps })}
                  </span>
                  <span className="startup-examples-subtitle">
                    {progress?.kind === "step" ? t("examples.row_in_progress") : t(film.subtitleKey)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {lone && (
          <p className="startup-examples-detail">
            {t(lone.detailKey)}
            <span className="startup-examples-meta">{t(lone.metaKey)}</span>
          </p>
        )}
      </div>
      <ExampleMonitor
        film={shown}
        playing={pointed !== null}
        onPoint={(on) => setPointed(on ? shown.key : null)}
        onOpen={disabled ? undefined : () => showExampleProjects(shown.key)}
      />
    </div>
  );
}

interface MonitorProps {
  film: ExampleFilm;
  playing: boolean;
  onPoint: (on: boolean) => void;
  /// Absent while the screen is busy.
  onOpen: (() => void) | undefined;
}

/// A fixed 16:9 frame: the picture fitted whole at its own shape, the rest
/// filled with a dim blur of the same frame, and the shape named in a corner.
/// The row it mirrors is the control, so the monitor stays out of the
/// accessibility tree and the tab order.
function ExampleMonitor({ film, playing, onPoint, onOpen }: MonitorProps) {
  const [frame, setFrame] = useState(film.poster);
  useEffect(() => {
    setFrame(film.poster);
    if (!playing || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const timer = window.setInterval(() => setFrame((i) => (i + 1) % film.frames.length), FRAME_MS);
    return () => window.clearInterval(timer);
  }, [film, playing]);
  const src = film.frames[frame];
  return (
    <div
      className="startup-monitor"
      aria-hidden="true"
      data-playing={playing || undefined}
      onMouseEnter={() => onPoint(true)}
      onMouseLeave={() => onPoint(false)}
      onClick={onOpen}
    >
      <img className="startup-monitor-ambient" src={src} alt="" draggable={false} />
      <img className="startup-monitor-picture" src={src} alt="" draggable={false} />
      <span className="startup-monitor-aspect">{film.aspect}</span>
      <span className="startup-monitor-duration">{film.duration}</span>
    </div>
  );
}
