import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";

import { Button } from "@/components/ui/button";
import { AppDialog } from "../components/AppDialog";
import { requestSettings } from "../settings/settingsRequest";
import { useScreenRecordingSettings } from "../settings/appSettingsStore";
import {
  SCREEN_RECORDING_STOP_SHORTCUT,
  type ScreenRecordingSource,
  type ScreenRecordingSourcesReply,
} from "../../shared/screenRecording";
import { stopShortcutLabel } from "./labels";
import {
  beginScreenRecording,
  closeScreenRecordingPrompt,
  discardScreenRecording,
  useScreenRecordingStore,
} from "./screenRecordingStore";

/// Record Screen: pick a display or a window and start. The dialog closes at
/// Start; how the recording is made is set in Settings → Recording. Rendered
/// by App, so a recording ends with the editor it was started in.
export function ScreenRecordingDialog() {
  const choosing = useScreenRecordingStore((s) => s.phase === "choosing");
  // The editor unmounts when its project closes or is replaced.
  useEffect(() => discardScreenRecording, []);
  if (!choosing) return null;
  return <Choose />;
}

/// The source list is read at each opening: windows come and go, and it is
/// where a missing permission shows.
function Choose() {
  const { t } = useTranslation();
  const settings = useScreenRecordingSettings();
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
  const openSettings = (): void => {
    closeScreenRecordingPrompt();
    requestSettings("recording");
  };

  return (
    <AppDialog
      title={t("screen_recording.title")}
      onClose={closeScreenRecordingPrompt}
      panelClassName="new-project-panel screen-recording-panel"
    >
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
      <p className="settings-toggle-hint screen-recording-summary">
        <span>
          {t("screen_recording.summary", {
            size: t(`screen_recording.size_${settings.size}`),
            fps: settings.fps,
            quality: t(`screen_recording.quality_${settings.quality}`),
          })}
        </span>
        <Button size="xs" onClick={openSettings}>
          {t("screen_recording.open_settings")}
        </Button>
      </p>
      <p className="settings-toggle-hint">
        {t("screen_recording.stop_hint", { keys: stopShortcutLabel(SCREEN_RECORDING_STOP_SHORTCUT) })}
      </p>
      <footer className="new-project-actions">
        <Button size="lg" onClick={closeScreenRecordingPrompt}>
          {t("screen_recording.cancel")}
        </Button>
        <Button
          variant="default"
          size="lg"
          disabled={!canStart}
          onClick={() => {
            if (reply?.kind === "system-picker") beginScreenRecording(null);
            else beginScreenRecording(picked, sources.find((source) => source.id === picked)?.name ?? null);
          }}
        >
          {t("screen_recording.start")}
        </Button>
      </footer>
    </AppDialog>
  );
}
