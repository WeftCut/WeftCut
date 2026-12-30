// One example film's dialog (ADR 0204): the finished project and the
// materials, each with its size, where its download stands, and the one
// action that fits.
// Closing it stops nothing: a download goes on and opens its project by itself.
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Button } from "@/components/ui/button";
import { AppDialog } from "../components/AppDialog";
import { packPercent } from "../pack/packJobs";
import { listenForPackJobs, usePackJobStore } from "../pack/packJobStore";
import { formatBytes } from "../lib/formatBytes";
import type { ExampleId, ExampleStatus } from "../ipc";
import {
  cancelExample,
  holdExampleDialogShown,
  onExampleOpened,
  onExampleProjectsRequested,
  openExample,
  removeExampleDownload,
  useExampleProjectsStore,
  useExampleStatuses,
  type ExampleProblem,
} from "./exampleProjectsStore";
import { exampleFilm, type ExampleFilm, type ExampleFilmKey } from "./exampleFilms";

/// Mounted once per surface (start screen, editor); renders the dialog while
/// it is asked for, and closes it once an example it opened is open.
export function ExampleProjectsHost() {
  const [film, setFilm] = useState<ExampleFilmKey | null>(null);
  useEffect(() => onExampleProjectsRequested(setFilm), []);
  useEffect(() => onExampleOpened(() => setFilm(null)), []);
  return film !== null ? <ExampleProjectsDialog film={exampleFilm(film)} onClose={() => setFilm(null)} /> : null;
}

export function ExampleProjectsDialog({ film, onClose }: { film: ExampleFilm; onClose: () => void }) {
  const { t } = useTranslation();
  const statuses = useExampleStatuses();
  useEffect(() => holdExampleDialogShown(), []);
  useEffect(listenForPackJobs, []);
  const statusOf = (id: ExampleId) => statuses?.find((s) => s.id === id) ?? null;
  return (
    <AppDialog title={t("examples.title")} onClose={onClose} panelClassName="settings-panel example-projects-panel">
      <div className="settings-body">
        <div className="settings-card">
          <div className="example-film-hero">
            <img className="example-film-poster" src={film.frames[film.poster]} alt="" draggable={false} />
            <div className="example-film-text">
              <h3 className="example-film-title">{film.title}</h3>
              <p className="settings-blurb">{t(film.detailKey)}</p>
            </div>
          </div>
          <div className="example-cards">
            <ExampleCard id={film.finished} status={statusOf(film.finished)} />
            <ExampleCard id={film.materials} status={statusOf(film.materials)} />
          </div>
        </div>
      </div>
    </AppDialog>
  );
}

const CARD_COPY: Record<ExampleId, { title: string; body: string; note?: string }> = {
  "threads-finished": { title: "examples.finished_title", body: "examples.finished_body" },
  "threads-materials": { title: "examples.materials_title", body: "examples.materials_body", note: "examples.materials_note" },
};

/// Pinned pack sizes in whole megabytes, as the release page states them.
function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1e6)} MB`;
}

function downloadPercent(status: ExampleStatus): number | null {
  if (status.pack.state !== "downloading") return null;
  const total = status.pack.total > 0 ? status.pack.total : status.bytes;
  return total > 0 ? Math.min(100, Math.floor((status.pack.received * 100) / total)) : 0;
}

function packStateLabel(t: TFunction, status: ExampleStatus): string {
  switch (status.pack.state) {
    case "absent": return t("examples.state_absent");
    case "queued": return t("examples.state_queued");
    case "downloading": return t("examples.state_downloading", { percent: downloadPercent(status) ?? 0 });
    case "cached": return t("examples.state_cached");
    case "error": return t("examples.state_error");
  }
}

/// One short line for what went wrong.
export function describeExampleProblem(t: TFunction, problem: ExampleProblem): string {
  switch (problem.kind) {
    case "verify": return t("examples.failed_verify");
    case "download": return t("examples.failed_download", { message: problem.message });
    case "failed": return t("examples.failed_open", { message: problem.message });
    case "remove": return t("examples.failed_remove", { message: problem.message });
    case "unpack": {
      const { refusal } = problem;
      if (refusal.refusal === "NotEnoughSpace") {
        return t("examples.failed_space", { needed: formatBytes(refusal.needed), available: formatBytes(refusal.available) });
      }
      if (refusal.refusal === "PackBusy") return t("examples.failed_busy");
      return t("examples.failed_unpack");
    }
  }
}

/// What the card's progress row shows, or null when nothing runs.
type Progress =
  | { kind: "download"; percent: number | null }
  | { kind: "opening"; percent: number | null };

function ExampleCard({ id, status }: { id: ExampleId; status: ExampleStatus | null }) {
  const { t } = useTranslation();
  const opening = useExampleProjectsStore((s) => s.opening[id] === true);
  const latest = useExampleProjectsStore((s) => s.latest === id);
  const problem = useExampleProjectsStore((s) => s.problems[id] ?? null);
  const unpack = usePackJobStore((s) => (s.job?.kind === "unpack" && !s.job.cancelling ? s.job : null));
  const titleId = useId();
  const progressId = useId();
  const copy = CARD_COPY[id];

  const pack = status?.pack.state ?? "absent";
  const downloading = pack === "queued" || pack === "downloading";
  const progress: Progress | null = status === null
    ? null
    : downloading
      ? { kind: "download", percent: downloadPercent(status) }
      // Past the download: the check, the unpack (its percent is the pack
      // pill's), the open.
      : opening
        ? { kind: "opening", percent: unpack ? packPercent(unpack) ?? null : null }
        : null;
  const hasCopy = status?.folder != null;
  const ready = hasCopy || pack === "cached";
  const size = status ? megabytes(status.bytes) : "";
  const problemLine = problem
    ? describeExampleProblem(t, problem)
    : status?.pack.state === "error"
      ? t("examples.failed_download", { message: status.pack.message })
      : null;

  // The control under the pointer or the keyboard goes away as the card
  // starts working; Cancel takes the focus so the keyboard stays in the card.
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const working = progress !== null;
  const removable = pack === "cached" && !working;
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (working && (active === null || active === document.body)) cancelRef.current?.focus({ preventScroll: true });
  }, [working, opening]);

  const run = (fresh: boolean, reopenWalkthrough = false) => void openExample(id, { fresh, reopenWalkthrough });

  // None while this window waits on the example's open. A download main
  // resumed on its own has no open waiting on it, so the card still offers one.
  let actions: ReactNode = null;
  if (status !== null && !opening) {
    if (id === "threads-materials" && hasCopy) {
      actions = (
        <>
          <Button variant="default" size="lg" onClick={() => run(false, true)}>{t("examples.continue")}</Button>
          <Button variant="secondary" size="lg" onClick={() => run(true)}>{t("examples.start_over")}</Button>
        </>
      );
    } else if (downloading) {
      actions = <Button variant="secondary" size="lg" onClick={() => run(false)}>{t("examples.open_when_done")}</Button>;
    } else {
      actions = (
        <Button variant="default" size="lg" onClick={() => run(false)}>
          {ready ? t("examples.open") : t("examples.download_open", { size })}
        </Button>
      );
    }
  }

  const progressLabel = progress === null
    ? ""
    : progress.kind === "download"
      ? pack === "queued" ? t("examples.state_queued") : t("examples.state_downloading", { percent: progress.percent ?? 0 })
      : progress.percent === null ? t("examples.opening") : t("examples.unpacking", { percent: progress.percent });

  return (
    <section className="example-card" aria-labelledby={titleId} data-example={id} data-busy={working || undefined}>
      <h3 id={titleId} className="example-card-title">{t(copy.title)}</h3>
      <p className="example-card-body">{t(copy.body)}</p>
      {copy.note && <p className="example-card-note">{t(copy.note)}</p>}
      <p className="example-card-meta">
        {status === null ? "\u00a0" : working ? size : t("examples.size_state", { size, state: packStateLabel(t, status) })}
      </p>
      {/* Progress and the buttons share one slot sized for the progress, so
          the card keeps its height whichever of them it shows. */}
      <div className="example-card-footer">
        {progress !== null ? (
          <div className="example-card-status">
            <div className="example-card-progress-line">
              <span id={progressId} role="status">{progressLabel}</span>
              <Button ref={cancelRef} variant="ghost" size="sm" onClick={() => cancelExample(id)}>{t("examples.cancel")}</Button>
            </div>
            <div
              className="progress-track example-card-progress"
              role="progressbar"
              aria-labelledby={progressId}
              aria-valuemin={0}
              aria-valuemax={100}
              {...(progress.percent !== null ? { "aria-valuenow": progress.percent } : { "data-indeterminate": true })}
            >
              <div className="progress-fill" style={progress.percent !== null ? { width: `${progress.percent}%` } : undefined} />
            </div>
            {opening && latest && progress.kind === "download" && (
              <p className="example-card-hint">{t("examples.opens_when_done")}</p>
            )}
          </div>
        ) : problemLine !== null ? (
          <p className="example-card-problem" role="alert">{problemLine}</p>
        ) : null}
        {(actions !== null || removable) && (
          <div className="example-card-actions">
            {actions}
            {removable && (
              <button type="button" className="example-card-remove" onClick={() => void removeExampleDownload(id)}>
                {t("examples.remove_download")}
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
