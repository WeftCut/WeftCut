import { useId, useState } from "react";
import { AppInput } from "../components/AppInput";
import { AppIcon } from "../components/AppIcon";
import { LoaderCircle } from "lucide-react";
import { faultDetail, type ExportFault } from '../../shared/exportFault';
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";

import { AppDialog } from "../components/AppDialog";
import { Button } from "@/components/ui/button";
import { rendererOS, type RendererOS } from "@/platform";

export interface ExportProgress {
  progress: number;
  currentTimeUs: number;
  frame: number;
  fps: number;
  speed: number;
}

export interface ExportComplete {
  outputPath: string;
  durationUs: number;
}

export type ExportState = ExportPhase & { background?: boolean; job?: import('../../shared/exportJob').ExportJob; onCancel?: () => void };
type ExportPhase =
  // Readiness waits and frame export provide their own cancellation handler.
  | { kind: "starting" }
  // `queued`: admission waits for the resource budget (the job's `queued` state).
  | { kind: "preparing"; labels: string[]; message?: string; onCancel?: () => void; queued?: NonNullable<import('../../shared/exportJob').ExportJob['queued']> }
  | { kind: "progress"; progress: ExportProgress; onCancel?: () => void }
  // The tail after the last frame is encoded: flush the native sink, render
  // audio, stream-copy mux. It used to be invisible — the panel sat frozen at
  // 100% with the Worker's stale fps for its whole duration, and an e2e
  // liveness probe watching the frame counter could not tell that tail apart
  // from a wedge (which is what `export_eos_tail` exists to catch). Naming the
  // step makes both the user's wait and the probe's stall budget honest.
  | { kind: "finalizing"; step: FinalizeStep }
  | { kind: "complete"; payload: ExportComplete }
  // `fault` is what main records for the agent; `detail` is its localized
  // sentence for Technical details (`failedState`).
  | { kind: "error"; fault: ExportFault; detail: string; onRetry?: (filename?: string) => Promise<void>; onDiscard?: () => Promise<void> };

/// The error state for `fault`, its technical detail in the UI language.
/// Several faults the start gate refused together keep the first's headline;
/// the technical details say each one, in order.
export function failedState(t: TFunction, fault: ExportFault | readonly [ExportFault, ...ExportFault[]]): Extract<ExportPhase, { kind: "error" }> {
  const faults: readonly ExportFault[] = Array.isArray(fault) ? fault : [fault as ExportFault];
  return { kind: "error", fault: faults[0]!, detail: faults.map(f => faultDetail(t, f)).join("\n") };
}

/// Whether a failed export offers "Retry with software encoding" (ADR 0192
/// §4): a hardware encoder failed, at any stage, under `hw_accel: auto`, and
/// the job is over. A finishing retry keeps its own encode, so it never does.
export function offersSoftwareRetry(state: ExportState): boolean {
  return state.kind === "error" && !state.onRetry && state.job?.state === "failed"
    && state.fault.error === "EncoderFailed" && state.fault.encoder?.hardware === true
    && state.job.settings.hwAccel === "auto";
}

/// Ordered as they run. `sink` only occurs on the native-encode path.
export type FinalizeStep = "sink" | "audio" | "mux";

/// Spelled out rather than built as `export.finalize_${step}` so adding a step
/// to the union is a compile error here, not a missing-key string at runtime.
const FINALIZE_STEP_KEY: Record<FinalizeStep, string> = {
  sink: "export.finalize_sink",
  audio: "export.finalize_audio",
  mux: "export.finalize_mux",
};

/// What a running export is doing, in the words both progress surfaces show
/// (this dialog and the status-bar pill during preview-during-export).
/// `percent` exists only while frames encode: the other phases have no
/// measurable fraction, so their surfaces spin instead.
export function exportPhaseView(state: ExportState, t: TFunction): { phase: string; percent?: number } {
  if (state.job?.phase === "cancelling") return { phase: t("export.cancelling") };
  switch (state.kind) {
    case "progress":
      return { phase: t("export.phase_encode"), percent: Math.max(0, Math.min(100, Math.round(state.progress.progress * 100))) };
    case "finalizing": return { phase: t(FINALIZE_STEP_KEY[state.step]) };
    case "preparing": return { phase: state.message ?? t("export.phase_prepare") };
    default: return { phase: t("export.starting") };
  }
}

/// The reveal button names the file manager per OS ("Reveal in Finder",
/// "Reveal in Explorer"), the way Premiere and Resolve label it. Spelled out
/// for the same reason as FINALIZE_STEP_KEY: a new RendererOS is a compile
/// error here, not a missing-key string at runtime.
export const REVEAL_KEY: Record<RendererOS, string> = {
  windows: "export.reveal_windows",
  mac: "export.reveal_mac",
  linux: "export.reveal_linux",
};

export function ExportPanel({
  state,
  onClose,
  onPlay,
  onReveal,
  onOpenSettings,
  onRetrySoftware,
}: {
  state: ExportState;
  onClose: () => void;
  /// When set, the panel renders a "Play" button next to the dismiss
  /// button on the complete state. Clicking opens a popup window
  /// playing the just-exported file.
  onPlay?: (path: string) => void;
  /// When set, the complete state also offers to reveal the exported file
  /// in the OS file manager (label per OS, see REVEAL_KEY).
  onReveal?: (path: string) => void;
  onOpenSettings?: () => void;
  /// Starts job `jobId` again on the software encoder, this once; shown only
  /// where `offersSoftwareRetry` holds.
  onRetrySoftware?: (jobId: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const renameId = useId();
  const [renaming, setRenaming] = useState(false);
  const [retryFilename, setRetryFilename] = useState("");
  const [actionError, setActionError] = useState("");
  const [pendingAction, setPendingAction] = useState(false);
  const cancelling = state.job?.phase === "cancelling";
  const dismissable = !cancelling && (state.kind === "complete" || state.kind === "error");
  const retryable = !cancelling && state.kind === "error" && !!state.onRetry;
  const fault = state.kind === "error" ? state.fault : undefined;
  const resourceError = fault?.error === "ResourceBusy" || fault?.error === "ResourceBudget";
  // No Performance setting helps an export the host cannot hold alone.
  const settingsHelp = resourceError && !(fault?.error === "ResourceBudget" && fault.host);
  const memorySteps = state.kind === "error" ? [] : state.job?.memory_steps ?? [];
  // Only a reduced plan's refusal says no smaller plan helps; one claim over
  // the allowance keeps the generic headline.
  const resourceMessage = fault?.error === "ResourceBudget" && fault.host ? "export.resource_host"
    : fault?.error === "ResourceBudget" && fault.plan_reduced ? "export.resource_budget"
    : fault?.error === "ResourceBusy" && fault.reason !== "busy" ? "export.resource_pressure" : "export.resource_unavailable";
  // A finalization retry repeats only the steps that do not encode, so it
  // keeps its own hint; otherwise the stall hint names the software encoder.
  const stalled = fault?.error === "EncoderFailed" && fault.stage === "stalled";
  const softwareRetry = !cancelling && !!onRetrySoftware && offersSoftwareRetry(state);
  // Publication can choose a new name. Completion always shows the saved path.
  const outputPath = state.kind === "complete" ? state.payload.outputPath : state.job?.output_path;
  const separator = outputPath ? Math.max(outputPath.lastIndexOf("/"), outputPath.lastIndexOf("\\")) : -1;
  const filename = outputPath?.slice(separator + 1) || state.job?.filename;
  const directory = outputPath?.slice(0, separator + 1);
  const title = cancelling ? t("export.title") : state.kind === "complete" ? t("export.notify_done_title")
    : state.kind === "error" ? t(retryable ? "export.pending_title" : "export.notify_failed_title") : t("export.title");
  const { phase, percent } = exportPhaseView(state, t);

  const runAction = async (action: () => Promise<void>) => {
    if (pendingAction) return;
    setPendingAction(true);
    setActionError("");
    try { await action(); }
    catch (error) { setActionError(String(error)); }
    finally { setPendingAction(false); }
  };

  return (
    <AppDialog title={title} onClose={dismissable && !retryable ? onClose : undefined}
      panelClassName="settings-panel export-progress-panel">
      <div className="export-progress-body">
        {!dismissable && (
          <section className="export-work" aria-label={phase}>
            <div className="export-phase-row">
              <p className="export-progress-status" role="status">
                {percent === undefined && <span className="export-wait" role="progressbar" aria-label={phase}>
                  <AppIcon icon={LoaderCircle} size="body" className="export-spinner" aria-hidden />
                </span>}
                {phase}
              </p>
              {percent !== undefined && <span className="export-percent">{percent}%</span>}
            </div>
            {percent !== undefined && <div className="progress-track"
              role="progressbar" aria-label={phase} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
              <div className="progress-fill" style={percent === undefined ? undefined : { width: `${percent}%` }} />
            </div>}
          </section>
        )}
        {!cancelling && state.kind === "error" && (
          <div className="settings-warn export-failure" role="alert">
            <p className="export-progress-status">{resourceError ? t(resourceMessage) : stalled ? t("export.encoder_stalled")
              : t(retryable ? "export.retry_hint" : "export.failure_hint")}</p>
            {resourceError && retryable && <p className="export-progress-detail">{t("export.retry_hint")}</p>}
            {stalled && <p className="export-progress-detail">{t(retryable ? "export.retry_hint" : "export.encoder_stalled_hint")}</p>}
          </div>
        )}
        {memorySteps.includes("alone") && state.kind !== "complete" && <p className="export-progress-detail">{t("export.memory_alone")}</p>}
        {memorySteps.includes("low_memory_encoder") && <p className="export-progress-detail">{t(state.kind === "complete" ? "export.memory_low_encoder_done" : "export.memory_low_encoder")}</p>}
        {filename && (
          <div className="export-destination">
            <p className="export-output-name">{filename}</p>
            {directory && <p className="export-output-directory">{directory}</p>}
            {retryable && (
              <div className="export-rename">
                <Button variant="ghost" size="sm" aria-expanded={renaming} aria-controls={renameId}
                  disabled={pendingAction} onClick={() => { setRenaming(!renaming); setRetryFilename(filename); }}>
                  {t(renaming ? "export.keep_filename" : "export.change_filename")}
                </Button>
                {renaming && <div id={renameId} className="export-rename-field">
                  <label htmlFor={`${renameId}-input`}>{t("export.new_filename")}</label>
                  <AppInput id={`${renameId}-input`} value={retryFilename} onValueChange={setRetryFilename}
                    disabled={pendingAction} aria-describedby={`${renameId}-hint`} autoFocus />
                  <p id={`${renameId}-hint`}>{t("export.filename_hint")}</p>
                </div>}
              </div>
            )}
          </div>
        )}
        {!cancelling && state.kind === "error" && (
          <details className="export-error-details">
            <summary>{t("export.technical_details")}</summary>
            <pre>{actionError || state.detail}</pre>
          </details>
        )}
        {!cancelling && actionError && <p className="export-action-error" role="alert">{t("export.action_failed")}</p>}
      </div>
      {!cancelling && (state.onCancel || dismissable) && (
        <div className="export-actions export-progress-footer">
          {state.kind === "error" && state.onDiscard && (
            <Button variant="ghost" size="lg" disabled={pendingAction} onClick={() => { void runAction(() => state.onDiscard!()); }}>{t("export.discard_pending")}</Button>
          )}
          {!dismissable && state.onCancel && (
            <Button variant="secondary" size="lg" onClick={state.onCancel}>{t("export.preparing_cancel")}</Button>
          )}
          {dismissable && !retryable && (
            <Button variant={state.kind === "complete" && !onReveal && !onPlay || state.kind === "error" && !(settingsHelp && onOpenSettings) && !softwareRetry ? "default" : "secondary"}
              size="lg" onClick={onClose}>{t("export.dismiss")}</Button>
          )}
          {state.kind === "complete" && onPlay && (
            <Button variant={onReveal ? "secondary" : "default"} size="lg"
              onClick={() => onPlay(state.payload.outputPath)} title={t("export.play_hint")}>{t("export.play")}</Button>
          )}
          {state.kind === "complete" && onReveal && (
            <Button variant="default" size="lg" onClick={() => onReveal(state.payload.outputPath)}
              title={t("export.reveal_hint")}>{t(REVEAL_KEY[rendererOS])}</Button>
          )}
          {softwareRetry && (
            <Button variant="default" size="lg" disabled={pendingAction}
              onClick={() => { void runAction(() => onRetrySoftware!(state.job!.job_id)); }}>{t("export.retry_software")}</Button>
          )}
          {settingsHelp && onOpenSettings && (
            <Button variant={retryable ? "secondary" : "default"} size="lg" disabled={pendingAction} onClick={onOpenSettings}>{t("export.open_settings")}</Button>
          )}
          {state.kind === "error" && state.onRetry && (
            <Button variant="default" size="lg" disabled={pendingAction || renaming && !retryFilename.trim()}
              onClick={() => { void runAction(() => state.onRetry!(renaming ? retryFilename.trim() : undefined)); }}>{t("export.retry_finalize")}</Button>
          )}
        </div>
      )}
    </AppDialog>
  );
}
