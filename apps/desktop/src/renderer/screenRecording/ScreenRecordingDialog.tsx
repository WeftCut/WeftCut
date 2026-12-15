import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";

import { Button } from "@/components/ui/button";
import { AppDialog } from "../components/AppDialog";
import { AppInput } from "../components/AppInput";
import { requestSettings } from "../settings/settingsRequest";
import { useScreenRecordingSettings } from "../settings/appSettingsStore";
import {
  type ScreenRecordingSource,
  type ScreenRecordingSourcesReply,
} from "../../shared/screenRecording";
import { useEffectiveBindings } from "../shortcuts/bindings-context";
import { resolveAccelerator } from "../shortcuts/match";
import { sourceLabel } from "./labels";
import { SourcePreview } from "./SourcePreview";
import {
  beginScreenRecording,
  closeScreenRecordingPrompt,
  discardScreenRecording,
  useScreenRecordingStore,
} from "./screenRecordingStore";

/// Record Screen: pick a display or a window, name the recording if wanted,
/// and start. The dialog closes at Start; how the recording is made is set in
/// Settings → Recording. Rendered by App, so a recording ends with the editor
/// it was started in.
export function ScreenRecordingDialog() {
  const choosing = useScreenRecordingStore((s) => s.phase === "choosing");
  // The editor unmounts when its project closes or is replaced.
  useEffect(() => discardScreenRecording, []);
  useEffect(() => window.api?.on?.("screenRecording:shortcut", value => {
    if (useScreenRecordingStore.getState().phase === "recording") {
      useScreenRecordingStore.setState({ stopShortcut: typeof value === "string" ? value : null });
    }
  }), []);
  if (!choosing) return null;
  return <Choose />;
}

/// The source list is read at each opening: windows come and go, and it is
/// where a missing permission shows. Sources are a list of names with one
/// preview, the picked one's, so a desktop full of windows stays readable and
/// only the picked source is captured.
function Choose() {
  const { t } = useTranslation();
  const settings = useScreenRecordingSettings();
  const stopKey = useEffectiveBindings("stopScreenRecording");
  const [reply, setReply] = useState<ScreenRecordingSourcesReply | null>(null);
  const [picked, setPicked] = useState("");
  const [name, setName] = useState("");
  const [starting, setStarting] = useState(false);
  const previewGate = useRef(Promise.resolve());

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
  const source = sources.find((candidate) => candidate.id === picked);
  const canStart = reply?.kind === "system-picker" || (reply?.kind === "sources" && source !== undefined);
  const start = (): void => {
    if (!canStart || starting) return;
    const choice = { sourceId: source?.id ?? null, sourceName: source ? sourceLabel(source, t) : null, name };
    // The preview closes first: its capture request must be answered before the recording makes its own.
    setStarting(true);
    void previewGate.current.then(() => beginScreenRecording(choice));
  };
  const openSettings = (): void => {
    closeScreenRecordingPrompt();
    requestSettings("recording");
  };
  const row = (item: ScreenRecordingSource) => {
    const label = sourceLabel(item, t);
    return (
      <Radio.Root key={item.id} value={item.id} className="screen-recording-source" title={item.label ? `${label} · ${item.label}` : label}>
        <span className="screen-recording-source-name">{label}</span>
        {item.label && <span className="screen-recording-source-detail">{item.label}</span>}
      </Radio.Root>
    );
  };
  const group = (kind: ScreenRecordingSource["kind"]) => {
    const items = sources.filter((item) => item.kind === kind);
    if (items.length === 0) return null;
    return (
      <>
        <span className="screen-recording-list-heading" aria-hidden="true">{t(`screen_recording.kind_${kind}s`)}</span>
        {items.map(row)}
      </>
    );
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
        <div className="screen-recording-picker">
          <RadioGroup
            className="screen-recording-list"
            value={picked}
            aria-label={t("screen_recording.source")}
            onValueChange={(next) => setPicked(next as string)}
          >
            {group("display")}
            {group("window")}
          </RadioGroup>
          <div className="screen-recording-preview">
            {source && !starting && <SourcePreview key={source.id} sourceId={source.id} gate={previewGate} />}
          </div>
        </div>
      )}
      <label className="new-project-row screen-recording-name">
        <span>{t("screen_recording.name")}</span>
        <AppInput
          value={name}
          placeholder={t("screen_recording.name_placeholder")}
          ariaLabel={t("screen_recording.name")}
          onValueChange={setName}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              start();
            }
          }}
          spellCheck={false}
          maxLength={120}
        />
      </label>
      <p className="settings-toggle-hint screen-recording-notes">
        <span>
          {t("screen_recording.summary", {
            size: t(`screen_recording.size_${settings.size}`),
            fps: settings.fps,
            quality: t(`screen_recording.quality_${settings.quality}`),
          })}
        </span>
        <span>{stopKey ? t("screen_recording.stop_hint", { keys: resolveAccelerator(stopKey) }) : t("screen_recording.stop_unavailable")}</span>
      </p>
      <footer className="new-project-actions">
        <Button variant="outline" size="lg" className="screen-recording-settings-link" onClick={openSettings}>
          {t("screen_recording.open_settings")}
        </Button>
        <Button size="lg" onClick={closeScreenRecordingPrompt}>
          {t("screen_recording.cancel")}
        </Button>
        <Button variant="default" size="lg" disabled={!canStart || starting} onClick={start}>
          {t("screen_recording.start")}
        </Button>
      </footer>
    </AppDialog>
  );
}
