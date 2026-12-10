import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";

import { Button } from "@/components/ui/button";
import { AppDialog } from "../components/AppDialog";
import { AppSelect } from "../components/AppSelect";
import { AppSwitch } from "../components/AppSwitch";
import type {
  ScreenRecordingFps,
  ScreenRecordingQuality,
  ScreenRecordingSize,
  ScreenRecordingSource,
  ScreenRecordingSourcesReply,
} from "../../shared/screenRecording";
import {
  beginScreenRecording,
  closeScreenRecordingPrompt,
  discardScreenRecording,
  setScreenRecordingSettings,
  stopScreenRecording,
  useScreenRecordingStore,
} from "./screenRecordingStore";

const SIZES: readonly ScreenRecordingSize[] = ["source", "1080p", "720p"];
const RATES: readonly ScreenRecordingFps[] = [30, 60];
const QUALITIES: readonly ScreenRecordingQuality[] = ["low", "medium", "high"];

/// `CommandOrControl+Shift+F9` as the keys this platform prints.
function shortcutLabel(accelerator: string, mac: boolean): string {
  return accelerator.replace("CommandOrControl", mac ? "⌘" : "Ctrl").replace("Shift", mac ? "⇧" : "Shift").split("+").join(mac ? "" : "+");
}

/// Record Screen: pick a display or window, three settings, then a running
/// recording with Stop and Discard. Rendered by App; mounted only while open.
export function ScreenRecordingDialog() {
  const open = useScreenRecordingStore((s) => s.phase !== "closed");
  if (!open) return null;
  return <ScreenRecordingDialogInner />;
}

function ScreenRecordingDialogInner() {
  const { t } = useTranslation();
  const choosing = useScreenRecordingStore((s) => s.phase === "choosing");

  return (
    <AppDialog
      title={t("screen_recording.title")}
      onClose={choosing ? closeScreenRecordingPrompt : undefined}
      panelClassName="new-project-panel screen-recording-panel"
    >
      {choosing ? <Choose /> : <Running />}
    </AppDialog>
  );
}

/// The source list and the Start button. The list is read at each opening:
/// windows come and go, and it is where a missing permission shows.
function Choose() {
  const { t } = useTranslation();
  const settings = useScreenRecordingStore((s) => s.settings);
  const fault = useScreenRecordingStore((s) => s.fault);
  const [reply, setReply] = useState<ScreenRecordingSourcesReply | null>(null);
  const [picked, setPicked] = useState("");

  useEffect(() => {
    let live = true;
    void window.api.screenRecording.sources()
      .catch((): ScreenRecordingSourcesReply => ({ kind: "error", reason: "capture" }))
      .then((next) => {
        if (!live) return;
        setReply(next);
        if (next.kind === "sources") setPicked(next.sources[0]?.id ?? "");
      });
    return () => {
      live = false;
    };
  }, []);

  const sources = reply?.kind === "sources" ? reply.sources : [];
  const canStart = reply?.kind === "system-picker" || (reply?.kind === "sources" && picked !== "");
  const kindLabel = (source: ScreenRecordingSource): string =>
    source.kind === "display" && source.width && source.height
      ? t("screen_recording.display_size", { width: source.width, height: source.height })
      : t(`screen_recording.kind_${source.kind}`);

  return (
    <>
      {reply === null && <p className="settings-toggle-hint">{t("screen_recording.loading")}</p>}
      {reply?.kind === "system-picker" && <p className="settings-toggle-hint">{t("screen_recording.system_picker")}</p>}
      {reply?.kind === "error" && (
        <p className="new-project-error">{t(`screen_recording.failure_${reply.reason.replace(/-/g, "_")}`)}</p>
      )}
      {sources.length > 0 && (
        <RadioGroup
          className="screen-recording-sources"
          value={picked}
          aria-label={t("screen_recording.source")}
          onValueChange={(next) => setPicked(next as string)}
        >
          {sources.map((source) => (
            <Radio.Root key={source.id} value={source.id} className="screen-recording-source" title={source.name}>
              <span className="screen-recording-thumb">
                {source.thumbnail !== "" && <img src={source.thumbnail} alt="" draggable={false} />}
              </span>
              <span className="screen-recording-source-name">{source.name}</span>
              <span className="screen-recording-source-kind">{kindLabel(source)}</span>
            </Radio.Root>
          ))}
        </RadioGroup>
      )}
      <div className="screen-recording-settings">
        <label className="new-project-row">
          <span>{t("screen_recording.size")}</span>
          <AppSelect
            value={settings.size}
            onValueChange={(size) => setScreenRecordingSettings({ size: size as ScreenRecordingSize })}
            ariaLabel={t("screen_recording.size")}
            options={SIZES.map((size) => ({ value: size, label: t(`screen_recording.size_${size}`) }))}
          />
        </label>
        <label className="new-project-row">
          <span>{t("screen_recording.frame_rate")}</span>
          <AppSelect
            value={String(settings.fps)}
            onValueChange={(fps) => setScreenRecordingSettings({ fps: Number(fps) as ScreenRecordingFps })}
            ariaLabel={t("screen_recording.frame_rate")}
            options={RATES.map((fps) => ({ value: String(fps), label: t("screen_recording.fps", { fps }) }))}
          />
        </label>
        <label className="new-project-row">
          <span>{t("screen_recording.quality")}</span>
          <AppSelect
            value={settings.quality}
            onValueChange={(quality) => setScreenRecordingSettings({ quality: quality as ScreenRecordingQuality })}
            ariaLabel={t("screen_recording.quality")}
            options={QUALITIES.map((quality) => ({ value: quality, label: t(`screen_recording.quality_${quality}`) }))}
          />
        </label>
      </div>
      <label className="settings-toggle-row">
        <AppSwitch checked={settings.minimize} onCheckedChange={(minimize) => setScreenRecordingSettings({ minimize })} />
        <span className="settings-toggle-label">{t("screen_recording.minimize")}</span>
      </label>
      {fault && (
        <p className="new-project-error">
          {t(`screen_recording.failure_${fault.reason.replace(/-/g, "_")}`)}
          {fault.kept ? ` ${t("screen_recording.failure_kept", { path: fault.kept })}` : ""}
        </p>
      )}
      <footer className="new-project-actions">
        <Button size="lg" onClick={closeScreenRecordingPrompt}>
          {t("screen_recording.cancel")}
        </Button>
        <Button
          variant="default"
          size="lg"
          disabled={!canStart}
          onClick={() => beginScreenRecording(reply?.kind === "system-picker" ? null : picked)}
        >
          {t("screen_recording.start")}
        </Button>
      </footer>
    </>
  );
}

function elapsedLabel(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number): string => String(n).padStart(2, "0");
  const h = Math.floor(total / 3600);
  return `${h > 0 ? `${h}:` : ""}${two(Math.floor(total / 60) % 60)}:${two(total % 60)}`;
}

/// A recording that is starting, running or being finished.
function Running() {
  const { t } = useTranslation();
  const phase = useScreenRecordingStore((s) => s.phase);
  const startedAtMs = useScreenRecordingStore((s) => s.startedAtMs);
  const stopShortcut = useScreenRecordingStore((s) => s.stopShortcut);
  const [now, setNow] = useState(() => performance.now());
  const mac = navigator.platform.toLowerCase().includes("mac");

  useEffect(() => {
    if (phase !== "recording") return;
    const timer = window.setInterval(() => setNow(performance.now()), 500);
    return () => window.clearInterval(timer);
  }, [phase]);

  return (
    <>
      <p className="screen-recording-status" role="status">
        {phase === "starting" && t("screen_recording.starting")}
        {phase === "recording" && (
          <>
            <span className="screen-recording-dot" aria-hidden="true" />
            {t("screen_recording.recording", { time: elapsedLabel(now - (startedAtMs ?? now)) })}
          </>
        )}
        {phase === "finishing" && t("screen_recording.finishing")}
      </p>
      {phase === "recording" && stopShortcut && (
        <p className="settings-toggle-hint">{t("screen_recording.stop_hint", { keys: shortcutLabel(stopShortcut, mac) })}</p>
      )}
      <footer className="new-project-actions">
        <Button size="lg" disabled={phase === "finishing"} onClick={discardScreenRecording}>
          {t("screen_recording.discard")}
        </Button>
        <Button variant="default" size="lg" disabled={phase !== "recording"} onClick={stopScreenRecording}>
          {t("screen_recording.stop")}
        </Button>
      </footer>
    </>
  );
}
