import { stopShortcutLabel } from "../recording/labels";
import { useEffect, useReducer, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { AlertTriangleIcon, Hourglass } from "lucide-react";
import { AppIcon } from "@/components/AppIcon";
import { ProgressRing } from "@/components/ProgressRing";
import { useStatusPopover } from "@/components/useStatusPopover";
import { useAgentActivity } from "../agent/activityStore";
import { openAgentTab } from "../agent/openAgentTab";
import { ComputeJobStatus } from "../compute/ComputeJobStatus";
import { computeToolLabel, formatComputeDuration } from "../compute/computeJobView";
import { useComputeJobsStore } from "../compute/computeJobsStore";
import { useNow } from "../hooks/useNow";
import { layerDisplayName } from "../lib/layerName";
import { useDerivativeJobsStore } from "../state/derivativeJobsStore";
import { useProjectStore } from "../state/projectStore";
import type { AgentActivity } from "../../shared/agent-activity";
import type { ComputeJob } from "../../shared/compute-jobs";
import { exportPhaseView, type ExportState } from "../panels/ExportPanel";
import { listenForFontCopies, useFontCopiesStore, type FontCopies } from "./fontCopiesStore";
import { cancelPackJob, packBytes, packPercent } from "../pack/packJobs";
import { listenForPackJobs, usePackJobStore } from "../pack/packJobStore";
import type { PackJobProgress } from "../../shared/projectPack";
import { workView, type MediaWork, type WorkView } from "./workView";
import { elapsedLabel } from "../recording/elapsed";
import {
  cancelRecording,
  stopRecording,
  toggleRecordingPause,
  useRecordingStore,
  type RecordingPhase,
} from "../recording/recordingStore";
import { recordedMs } from "../../shared/recording";

/// What is running, as one pill: a screen recording, a background export
/// (preview during export), a pack or unpack, clip-compute jobs, agent calls
/// and derivative jobs, its details in a popover grouped by owner, the
/// recording first. Layout and behaviour: `docs/status-log.md` § Work pill.
export function WorkPill({ backgroundExport }: {
  /// A running export that leaves the editor usable; a foreground export
  /// shows its own dialog instead.
  backgroundExport?: ExportState | undefined;
}) {
  const { t } = useTranslation();
  const jobsById = useComputeJobsStore((s) => s.jobs);
  const activities = useAgentActivity((s) => s.snapshot?.activities);
  const derivativeJobs = useDerivativeJobsStore((s) => s.jobs);
  const fontCopies = useFontCopiesStore((s) => s.copies);
  useEffect(listenForFontCopies, []);
  const pack = usePackJobStore((s) => s.job);
  useEffect(listenForPackJobs, []);
  // Work held back by the show delay comes due without a store change: one
  // re-render at that moment, no standing clock.
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const view = workView({
    jobs: Object.values(jobsById),
    activities: activities ?? [],
    derivatives: Object.values(derivativeJobs),
    fontCopies,
    pack,
    now: Date.now(),
  });
  useEffect(() => {
    if (view.nextDueAt === null) return;
    const timer = setTimeout(rerender, Math.max(0, view.nextDueAt - Date.now()));
    return () => clearTimeout(timer);
  }, [view.nextDueAt]);

  // The export is the user's own and shows at once: no show delay.
  const exportStartedAt = useExportStartedAt(backgroundExport);
  const exportView = backgroundExport ? exportPhaseView(backgroundExport, t) : null;
  // So is a recording, from Start until its file is in the pool.
  const recordingPhase = useRecordingStore((s) => s.phase);
  const recordingPaused = useRecordingStore((s) => s.clock !== null && s.clock.pausedAt !== null);
  const recording = recordingPhase !== "idle" && recordingPhase !== "choosing";
  const counting = recordingPhase === "counting";
  const total = view.count + (backgroundExport ? 1 : 0) + (recording ? 1 : 0);

  // The popover goes with the last piece of work (the hook closes it with its
  // anchor), and does not come back open.
  const { open, close, rootRef, detailsId, triggerProps } = useStatusPopover();
  if (total === 0) return null;

  const waiting = !backgroundExport && !recording && view.waiting;
  // A pack leads after the export: both are the user's own and measured.
  const packLead = !exportView && view.pack ? { phase: packLabel(t, view.pack), percent: packPercent(view.pack) } : null;
  const label = recording
    ? total > 1 ? t("status_bar.work.with_more", { label: t("status_bar.work.recording"), count: total - 1 }) : t("status_bar.work.recording")
    : exportView
    ? exportLabel(t, exportView.percent, view.count)
    : packLead
      ? view.count > 1 ? t("status_bar.work.with_more", { label: packLead.phase, count: view.count - 1 }) : packLead.phase
      : pillLabel(t, view);
  // One group's rows say what they are, beside a trigger that names them, so
  // a lone group goes untitled; several are each titled to tell them apart.
  const groupCount = [recording, backgroundExport, view.pack, view.compute.length, view.agent.length, view.derivatives.length, view.fonts]
    .filter(Boolean).length;
  const titled = groupCount > 1;
  return (
    <div className="status-popover-anchor" ref={rootRef}>
      <button
        {...triggerProps}
        type="button"
        className={`status-bar-slot work-pill-trigger${waiting ? " is-waiting" : ""}`}
        data-testid="status-bar-work"
        data-state={waiting ? "waiting" : "working"}
        title={label}
        aria-label={label}
      >
        {recording
          ? <span
              className="recording-dot"
              data-state={counting ? "counting" : recordingPhase !== "recording" ? "idle" : recordingPaused ? "paused" : "recording"}
              aria-hidden="true"
            />
          : exportView
          ? <ProgressRing label={exportView.phase} percent={exportView.percent} />
          : packLead
            ? <ProgressRing label={packLead.phase} percent={packLead.percent} />
            : waiting
            ? <AppIcon icon={Hourglass} size="label" aria-hidden />
            : <span className="status-bar-spinner" aria-hidden="true" />}
        {recording ? <RecordingLead phase={recordingPhase} others={total - 1} /> : label}
      </button>
      {/* Beside the trigger, not only in the popover: the count is short. */}
      {counting && <CountdownCancel className="work-pill-cancel" />}
      {open && (
        <section id={detailsId} className="status-popover work-pill-details" aria-label={t("status_bar.work.title")}>
          {recording && (
            <WorkGroup title={t("status_bar.work.group_recording")} titled={titled}>
              <RecordingRow phase={recordingPhase} />
            </WorkGroup>
          )}
          {backgroundExport && exportView && exportStartedAt !== null && (
            <WorkGroup title={t("status_bar.work.group_export")} titled={titled}>
              <ExportRow state={backgroundExport} phase={exportView.phase} percent={exportView.percent} startedAt={exportStartedAt} />
            </WorkGroup>
          )}
          {view.pack && (
            <WorkGroup title={t("status_bar.work.group_pack")} titled={titled}>
              <PackRow job={view.pack} />
            </WorkGroup>
          )}
          <WorkDetails view={view} titled={titled} onLeave={close} />
        </section>
      )}
    </div>
  );
}

/// What a recording is doing: the seconds left before it starts, then its
/// recorded time once pictures arrive.
function useRecordingStatus(phase: RecordingPhase): string {
  const { t } = useTranslation();
  const clock = useRecordingStore((s) => s.clock);
  const countdown = useRecordingStore((s) => s.countdown);
  const now = useNow();
  if (phase === "finishing") return t("recording.finishing");
  if (phase === "counting" && countdown !== null) return t("recording.starting_in", { seconds: countdown });
  if (phase !== "recording" || clock === null) return t("recording.starting");
  const time = elapsedLabel(recordedMs(clock, now));
  return clock.pausedAt === null ? time : t("status_bar.work.recording_paused", { time });
}

/// The trigger's text while a recording leads: the time, and the rest counted
/// after it. Its own component so the clock runs only while a recording does.
function RecordingLead({ phase, others }: { phase: RecordingPhase; others: number }) {
  const { t } = useTranslation();
  const status = useRecordingStatus(phase);
  return <>{others > 0 ? t("status_bar.work.with_more", { label: status, count: others }) : status}</>;
}

/// Cancels the countdown: nothing has been recorded yet.
function CountdownCancel({ className }: { className: string }) {
  const { t } = useTranslation();
  return (
    <button type="button" className={className} onClick={() => cancelRecording("work-pill")} aria-label={t("recording.cancel_countdown")}>
      {t("status_bar.work.recording_cancel")}
    </button>
  );
}

/// The recording's one row: what it records and for how long, with Cancel
/// during the countdown, then Pause and Stop while it records, and a line once
/// Play timeline's guard stopped playback.
function RecordingRow({ phase }: { phase: RecordingPhase }) {
  const shortcut = useRecordingStore((s) => s.stopShortcut);
  const { t } = useTranslation();
  const status = useRecordingStatus(phase);
  const sourceName = useRecordingStore((s) => s.sourceName);
  const paused = useRecordingStore((s) => s.clock !== null && s.clock.pausedAt !== null);
  const guarded = useRecordingStore((s) => s.playbackGuarded);
  return (
    <li className="work-row" data-work="recording">
      <div className="work-row-line">
        <span className="work-row-name" title={sourceName ?? undefined}>{sourceName ?? t("status_bar.work.group_recording")}</span>
        <span className="work-row-elapsed">{status}</span>
      </div>
      {phase === "counting" && (
        <div className="work-row-detail">
          <span>{t("status_bar.work.recording_detail")}</span>
          <span className="work-row-actions">
            <CountdownCancel className="compute-job-cancel" />
          </span>
        </div>
      )}
      {phase === "recording" && (
        <div className="work-row-detail">
          <span>{shortcut ? t("status_bar.work.recording_detail") : t("recording.stop_unavailable")}</span>
          <span className="work-row-actions">
            <button
              type="button"
              className="compute-job-cancel"
              onClick={toggleRecordingPause}
              aria-label={t(paused ? "recording.resume" : "recording.pause")}
            >
              {t(paused ? "status_bar.work.recording_resume" : "status_bar.work.recording_pause")}
            </button>
            <button type="button" className="compute-job-cancel" onClick={() => stopRecording("work-pill")} title={shortcut ? stopShortcutLabel(shortcut) : t("recording.stop_unavailable")} aria-label={t("recording.stop")}>
              {t("status_bar.work.recording_stop")}
            </button>
          </span>
        </div>
      )}
      {guarded && phase === "recording" && (
        <div className="work-row-guard" role="status">
          <AppIcon icon={AlertTriangleIcon} size="caption" aria-hidden />
          <span>{t("recording.playback_guarded")}</span>
        </div>
      )}
    </li>
  );
}

/// When this export started showing here, per job: the job record carries no
/// start time, and the elapsed time must not restart when the popover opens.
function useExportStartedAt(state: ExportState | undefined): number | null {
  const key = state ? state.job?.job_id ?? "" : null;
  const [started, setStarted] = useState<{ key: string; at: number } | null>(null);
  if ((started?.key ?? null) !== key) {
    const next = key === null ? null : { key, at: Date.now() };
    setStarted(next);
    return next?.at ?? null;
  }
  return started?.at ?? null;
}

/// The export leads: "Export 42%", and "3 more" for the rest.
function exportLabel(t: TFunction, percent: number | undefined, others: number): string {
  const own = percent === undefined ? t("export.title") : t("export.pill", { percent });
  return others > 0 ? t("status_bar.work.with_more", { label: own, count: others }) : own;
}

/// One piece of work is named by what it does; several are counted.
function pillLabel(t: TFunction, view: WorkView): string {
  if (view.waiting) return t("status_bar.work.waiting", { count: view.count });
  if (view.count > 1) return t("status_bar.work.many", { count: view.count });
  const [job] = view.compute;
  if (job) return t(job.tool === "transcribe_clip" ? "status_bar.work.transcribing" : "status_bar.work.describing");
  if (view.fonts) return fontCopiesLabel(t, view.fonts);
  return t(view.agent.length > 0 ? "status_bar.work.agent" : "status_bar.work.derivatives");
}

/// "Packing 42%", "Unpacking 42%"; without a total yet, the work alone.
function packLabel(t: TFunction, job: PackJobProgress): string {
  const percent = packPercent(job);
  const kind = job.kind === "pack" ? "packing" : "unpacking";
  return percent === undefined ? t(`status_bar.work.${kind}`) : t(`status_bar.work.${kind}_percent`, { percent });
}

/// The pack file, the bar, then the bytes with Cancel. Percent and bytes only:
/// by product decision long work never shows a remaining-time estimate.
function PackRow({ job }: { job: PackJobProgress }) {
  const { t } = useTranslation();
  const percent = packPercent(job);
  const status = job.cancelling ? t("status_bar.work.pack_cancelling") : packBytes(t, job);
  return (
    <li className="work-row" data-work="pack">
      <div className="work-row-line">
        <span className="work-row-name">{job.file}</span>
        <span className="work-row-elapsed">{packLabel(t, job)}</span>
      </div>
      {percent !== undefined && (
        <div className="progress-track work-row-progress" aria-hidden="true">
          <div className="progress-fill" style={{ width: `${percent}%` }} />
        </div>
      )}
      <div className="work-row-detail">
        <span>{status}</span>
        {!job.cancelling && (
          <button
            type="button"
            className="compute-job-cancel"
            onClick={cancelPackJob}
            aria-label={t(job.kind === "pack" ? "status_bar.work.cancel_pack" : "status_bar.work.cancel_unpack")}
          >
            {t("compute.ui.cancel")}
          </button>
        )}
      </div>
    </li>
  );
}

/// "Copying fonts 2/6", or the close's wait for them.
function fontCopiesLabel(t: TFunction, copies: FontCopies): string {
  return copies.closing
    ? t("status_bar.work.fonts_closing")
    : t("status_bar.work.fonts_copying", { done: copies.done, total: copies.total });
}

/// The file and elapsed time, the bar, then the measured rate with Cancel. The
/// percent is the trigger's, right below. No remaining-time estimate: by product decision an export shows
/// percent and elapsed time, never a prediction.
function ExportRow({ state, phase, percent, startedAt }: {
  state: ExportState;
  phase: string;
  percent: number | undefined;
  startedAt: number;
}) {
  const { t } = useTranslation();
  const now = useNow();
  const cancelling = state.job?.phase === "cancelling";
  const progress = state.kind === "progress" ? state.progress : undefined;
  const elapsed = t("export.pill_elapsed", { time: formatComputeDuration(t, Math.max(0, now - startedAt)) });
  return (
    <li className="work-row" data-work="export">
      <div className="work-row-line">
        <span className="work-row-name">{state.job?.filename ?? t("export.title")}</span>
        <span className="work-row-elapsed">{elapsed}</span>
      </div>
      {percent !== undefined && (
        <div className="progress-track work-row-progress" aria-hidden="true">
          <div className="progress-fill" style={{ width: `${percent}%` }} />
        </div>
      )}
      <div className="work-row-detail">
        {/* Only the phase is live: the rate changes on every progress tick, and
            a live region around it would re-announce each one. */}
        <span className="sr-only" role="status">{phase}</span>
        <span>
          {progress && !cancelling ? t("export.pill_rate", { fps: Math.round(progress.fps), speed: progress.speed.toFixed(1) }) : phase}
        </span>
        {!cancelling && state.onCancel && (
          <button
            type="button"
            className="compute-job-cancel"
            onClick={state.onCancel}
            aria-label={t("export.cancel_export")}
          >
            {t("compute.ui.cancel")}
          </button>
        )}
      </div>
    </li>
  );
}

/// Split out so the one-second clock only runs while the popover is open.
function WorkDetails({ view, titled, onLeave }: { view: WorkView; titled: boolean; onLeave: () => void }) {
  const { t } = useTranslation();
  const openActivity = () => {
    onLeave();
    openAgentTab("activity");
  };
  return (
    <>
      {view.compute.length > 0 && (
        <WorkGroup title={t("status_bar.work.group_compute")} titled={titled}>
          {view.compute.map((job) => <ComputeRow key={job.job_id} job={job} />)}
        </WorkGroup>
      )}
      {view.agent.length > 0 && (
        <WorkGroup
          title={t("status_bar.work.group_agent")}
          titled={titled}
          action={<button type="button" className="work-group-link" onClick={openActivity}>{t("status_bar.work.open_agent_panel")}</button>}
        >
          {view.agent.map((activity) => <AgentRow key={activity.id} activity={activity} />)}
        </WorkGroup>
      )}
      {view.derivatives.length > 0 && (
        <WorkGroup title={t("status_bar.work.group_derivatives")} titled={titled}>
          {view.derivatives.map((media) => <MediaRow key={media.media_id} media={media} />)}
        </WorkGroup>
      )}
      {view.fonts && (
        <WorkGroup title={t("status_bar.work.group_fonts")} titled={titled}>
          <li className="work-row" data-work="fonts">
            <div className="work-row-line">
              <span className="work-row-name">{fontCopiesLabel(t, view.fonts)}</span>
            </div>
          </li>
        </WorkGroup>
      )}
    </>
  );
}

/// Rows carry no icon of their own (the one icon in a row is a clip job's
/// state), so with several groups the title tells them apart; a lone group is
/// untitled, its rows and the trigger naming the work. The name stays for
/// assistive technology either way. The title line holds the title alone; a
/// group's action (the agent link) closes the group at the bottom right, where
/// a row's Cancel ends its row, titled or not.
function WorkGroup({ title, titled, action, children }: {
  title: string;
  titled: boolean;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="work-group" role="group" aria-label={title}>
      {titled && <h3 className="work-group-header">{title}</h3>}
      <ul className="work-rows">{children}</ul>
      {action && <div className="work-group-footer">{action}</div>}
    </div>
  );
}

/// The job's clip and tool, the agent that asked when one did, then its live
/// status with Cancel, the same control the Activity row and the clip carry.
function ComputeRow({ job }: { job: ComputeJob }) {
  const { t } = useTranslation();
  const layer = useProjectStore((s) => s.layerById.get(job.layer_id));
  const media = useProjectStore((s) => s.mediaById.get(job.media_id));
  const clip = layer ? layerDisplayName(layer, t) : media?.label ?? t("status_bar.work.media_unnamed");
  return (
    <li className="work-row" data-work="compute">
      <div className="work-row-line">
        <span className="work-row-name">{t("status_bar.work.job_name", { tool: computeToolLabel(t, job.tool), clip })}</span>
        {job.origin.kind === "agent" && <span className="work-row-client">{job.origin.client}</span>}
      </div>
      <ComputeJobStatus job={job} variant="inline" />
    </li>
  );
}

function AgentRow({ activity }: { activity: AgentActivity }) {
  const { t } = useTranslation();
  const now = useNow();
  const started = Date.parse(activity.started_at);
  return (
    <li className="work-row" data-work="agent">
      <div className="work-row-line">
        <span className="work-row-name">{`${activity.client} · ${activity.tool}`}</span>
        {!Number.isNaN(started) && (
          <span className="work-row-elapsed">{formatComputeDuration(t, Math.max(0, now - started))}</span>
        )}
      </div>
    </li>
  );
}

function MediaRow({ media }: { media: MediaWork }) {
  const { t } = useTranslation();
  const item = useProjectStore((s) => s.mediaById.get(media.media_id));
  const kinds = [...new Set(media.kinds.map((kind) => derivativeKindLabel(t, kind)))].join(" · ");
  return (
    <li className="work-row" data-work="derivatives">
      <div className="work-row-line">
        <span className="work-row-name">{item?.label ?? t("status_bar.work.media_unnamed")}</span>
      </div>
      <div className="work-row-detail">{kinds}</div>
    </li>
  );
}

/// The proxy variants read as one kind, as the export's wait copy names them
/// (`app/exportRunner.ts`). A kind this build does not know shows as sent.
function derivativeKindLabel(t: TFunction, kind: string): string {
  switch (kind) {
    case "proxy":
    case "quick_proxy":
    case "proxy_bypass": return t("status_bar.work.kind_proxy");
    case "thumbnails": return t("status_bar.work.kind_thumbnails");
    case "waveform": return t("status_bar.work.kind_waveform");
    case "conform": return t("status_bar.work.kind_conform");
    case "audio_fx": return t("status_bar.work.kind_audio_fx");
    default: return kind;
  }
}
