import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";

import { Button } from "@/components/ui/button";
import { AppDialog } from "../components/AppDialog";
import { AppInput } from "../components/AppInput";
import { AppSelect } from "../components/AppSelect";
import { AppSwitch } from "../components/AppSwitch";
import { MicrophoneLevel } from "./MicrophoneLevel";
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
  type ScreenRecordingChoice,
  useScreenRecordingStore,
} from "./screenRecordingStore";

/// Record Screen: pick a video source and sound, name the recording if wanted,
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
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [permissions, setPermissions] = useState<{ camera: boolean; microphone: boolean } | null>(null);
  const [microphone, setMicrophone] = useState("");
  const [systemAudio, setSystemAudio] = useState(false);
  const [name, setName] = useState("");
  const [starting, setStarting] = useState<ScreenRecordingChoice | null>(null);
  const previewGate = useRef(Promise.resolve());

  // Unmount both previews before reopening a device for recording. An outstanding
  // display preview must also consume its one-shot grant before we arm another.
  useEffect(() => {
    if (!starting) return;
    let live = true;
    void previewGate.current.then(() => { if (live) beginScreenRecording(starting); });
    return () => { live = false; };
  }, [starting]);

  useEffect(() => {
    let live = true;
    let revision = 0;
    const refresh = async () => {
      const current = ++revision;
      const list = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      if (live && current === revision) setDevices(list.filter(d => d.deviceId));
    };
    const api = window.api.screenRecording;
    void api.permissions().catch(() => ({ camera: false, microphone: false })).then(async access => {
      if (!live) return;
      setPermissions(access);
      navigator.mediaDevices.addEventListener("devicechange", refresh);
      void refresh();
      return api.sources();
    })
      .catch((): ScreenRecordingSourcesReply => ({ kind: "error", reason: "capture" }))
      .then((next) => {
        if (!live || !next) return;
        setReply(next);
        if (next.kind === "sources") setPicked(current => current || next.sources[0]?.id || "");
        if (next.kind === "system-picker") setPicked(current => current || "picker");
      });
    return () => {
      live = false;
      navigator.mediaDevices.removeEventListener("devicechange", refresh);
    };
  }, []);

  const microphones = devices.filter(d => permissions?.microphone && d.kind === "audioinput");
  const cameras = devices.filter(d => permissions?.camera && d.kind === "videoinput");
  const sources: ScreenRecordingSource[] = reply?.kind === "sources" ? [...reply.sources] : [];
  if (reply?.kind === "system-picker") sources.push({ id: "picker", kind: "picker", name: t("screen_recording.system_source") });
  cameras.forEach((d, i) => sources.push({
    id: d.deviceId, kind: "camera", name: d.label || t("screen_recording.camera_number", { number: i + 1 }),
  }));
  const source = sources.find((candidate) => candidate.id === picked);
  const missingMic = !!microphone && !microphones.some(d => d.deviceId === microphone);
  const canStart = reply !== null && source !== undefined && !missingMic;
  const start = (): void => {
    if (!canStart || starting) return;
    setStarting({
      sourceId: source.kind === "camera" || source.kind === "picker" ? null : source.id,
      sourceName: source.kind === "picker" ? null : sourceLabel(source, t), name,
      ...(source.kind === "camera" ? { cameraId: source.id } : {}),
      ...(microphone ? { microphoneId: microphone } : {}),
      systemAudio: systemAudio && source.kind !== "camera",
    });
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
        {kind !== "picker" && <span className="screen-recording-list-heading" aria-hidden="true">{t(`screen_recording.kind_${kind}s`)}</span>}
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
      {permissions && !permissions.camera && <p className="settings-toggle-hint">{t("screen_recording.camera_denied")}</p>}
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
            {group("picker")}
            {group("camera")}
            {group("window")}
          </RadioGroup>
          <div className="screen-recording-preview">
            {source?.kind === "picker" && <span>{t("screen_recording.system_picker")}</span>}
            {source && source.kind !== "picker" && !starting && (
              <SourcePreview key={source.id} sourceId={source.id} camera={source.kind === "camera"} gate={previewGate} />
            )}
          </div>
        </div>
      )}
      <div className="screen-recording-sound">
        <div className="screen-recording-input">
          <span>{t("screen_recording.microphone")}</span>
          <AppSelect
            ariaLabel={t("screen_recording.microphone")}
            disabled={!permissions?.microphone || (!microphones.length && !missingMic)}
            value={microphone}
            onValueChange={setMicrophone}
            options={[
              { value: "", label: t("screen_recording.audio_off") },
              ...(missingMic ? [{ value: microphone, label: t("screen_recording.mic_unavailable"), disabled: true }] : []),
              ...microphones.map((d, i) => ({
                value: d.deviceId, label: d.label || t("screen_recording.mic_number", { number: i + 1 }),
              })),
            ]}
          />
          {microphone && !missingMic && !starting && <MicrophoneLevel key={microphone} deviceId={microphone} />}
          {permissions && !permissions.microphone && <span className="settings-toggle-hint">{t("screen_recording.mic_denied")}</span>}
        </div>
        {source?.kind !== "camera" && (
          <label className="screen-recording-system">
            <AppSwitch checked={systemAudio} onCheckedChange={setSystemAudio} ariaLabel={t("screen_recording.system_audio")} />
            <span>{t("screen_recording.system_audio")}</span>
          </label>
        )}
      </div>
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
        <Button variant="default" size="lg" disabled={!canStart || !!starting} onClick={start}>
          {t("screen_recording.start")}
        </Button>
      </footer>
    </AppDialog>
  );
}
