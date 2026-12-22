import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import {
  AlertCircleIcon,
  AppWindowIcon,
  CameraIcon,
  CrosshairIcon,
  MicIcon,
  MicOffIcon,
  MonitorIcon,
  ScreenShareIcon,
  SettingsIcon,
  TextAlignStartIcon,
  VideoIcon,
  VideoOffIcon,
  Volume2Icon,
  VolumeXIcon,
} from "lucide-react";

import { AppIcon } from "@/components/AppIcon";
import { Button } from "@/components/ui/button";
import { AppDialog } from "../components/AppDialog";
import { AppInput } from "../components/AppInput";
import { AppSelect } from "../components/AppSelect";
import { AppSwitch } from "../components/AppSwitch";
import { AppTimecodeField } from "../components/AppTimecodeField";
import { displayedFrameStartUs, formatTimecode } from "../frames";
import type { CompositionSummary } from "../ipc";
import { playheadClockUs } from "../state/playheadProjection";
import { usePreviewRenderTargetId } from "../state/compositionAnchorStore";
import { useGroupOrdinals, useOpenComposition, useProjectStore } from "../state/projectStore";
import { timelineTabLabel } from "../workspace/timelineTabName";
import { MicrophoneLevel } from "./MicrophoneLevel";
import { requestSettings } from "../settings/settingsRequest";
import { useRecordingSettings } from "../settings/appSettingsStore";
import {
  type RecordingSource,
  type RecordingSourcesReply,
} from "../../shared/recording";
import { useEffectiveBindings } from "../shortcuts/bindings-context";
import { isEditableTarget, isInTransientWidget, resolveAccelerator } from "../shortcuts/match";
import { rendererOS } from "../platform";
import { sourceLabel } from "./labels";
import { SourcePreview } from "./SourcePreview";
import { useTimelineHabit } from "./timelineHabits";
import {
  beginRecording,
  cancelRecording,
  closeRecordingPrompt,
  discardRecording,
  type RecordingChoice,
  type RecordingDestination,
  useRecordingStore,
} from "./recordingStore";

/// Where the playhead stands on `composition`'s clock, on the start of the frame it shows.
function playheadStartUs(composition: CompositionSummary | null): number {
  if (!composition) return 0;
  return displayedFrameStartUs(playheadClockUs(composition.id), composition.fps_num, composition.fps_den);
}

/// Record: pick a video source and sound, name the recording if wanted, and
/// start. The dialog closes at Start; how the recording is made is set in
/// Settings → Recording. Rendered by App, so a recording ends with the editor
/// it was started in.
export function RecordingDialog() {
  const choosing = useRecordingStore((s) => s.phase === "choosing");
  const counting = useRecordingStore((s) => s.phase === "counting");
  // The editor unmounts when its project closes or is replaced.
  useEffect(() => discardRecording, []);
  useEffect(() => window.api?.on?.("recording:shortcut", value => {
    if (useRecordingStore.getState().phase === "recording") {
      useRecordingStore.setState({ stopShortcut: typeof value === "string" ? value : null });
    }
  }), []);
  // Esc in the editor cancels the countdown, unless a field, menu or dialog
  // holding focus answers it, or an earlier listener already did.
  useEffect(() => {
    if (!counting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isEditableTarget(e.target) || isInTransientWidget(e.target)) return;
      e.preventDefault();
      cancelRecording("escape");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [counting]);
  if (!choosing) return null;
  return <Choose />;
}

/// The source list is read at each opening: windows come and go, and it is
/// where a missing permission shows. Sources are a list of names with one
/// preview, the picked one's, so a desktop full of windows stays readable and
/// only the picked source is captured. Video, like the microphone, is a switch
/// over its chooser: turned off, the recording is the microphone alone, an MP3.
function Choose() {
  const { t } = useTranslation();
  const settings = useRecordingSettings();
  const stopKey = useEffectiveBindings("stopRecording");
  const [reply, setReply] = useState<RecordingSourcesReply | null>(null);
  const [picked, setPicked] = useState("");
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [permissions, setPermissions] = useState<{ camera: boolean; microphone: boolean } | null>(null);
  const [videoEnabled, setVideoEnabled] = useState(true);
  const [micEnabled, setMicEnabled] = useState(false);
  const [microphone, setMicrophone] = useState("");
  const [systemAudio, setSystemAudio] = useState(false);
  const [name, setName] = useState("");
  const [starting, setStarting] = useState<RecordingChoice | null>(null);
  const previewGate = useRef(Promise.resolve());
  // The composition being edited, and where on it the take would start: the
  // playhead at each opening, as the prompt mounts per opening.
  const composition = useOpenComposition();
  const summary = useProjectStore((s) => s.summary);
  const ordinals = useGroupOrdinals();
  const [placeOnTimeline, setPlaceOnTimeline] = useTimelineHabit("placeOnTimeline");
  const [playTimeline, setPlayTimeline] = useTimelineHabit("playTimeline");
  const [startUs, setStartUs] = useState(() => playheadStartUs(composition));
  // Playback plays what the preview draws: a preview locked to another timeline holds Play timeline off.
  const previewShowsTimeline = usePreviewRenderTargetId() === composition?.id;

  // Unmount both previews before reopening a device for recording. An outstanding
  // display preview must also consume its one-shot grant before we arm another.
  useEffect(() => {
    if (!starting) return;
    let live = true;
    void previewGate.current.then(() => { if (live) beginRecording(starting); });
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
    const api = window.api.recording;
    void api.permissions().catch(() => ({ camera: false, microphone: false })).then(async access => {
      if (!live) return;
      setPermissions(access);
      navigator.mediaDevices.addEventListener("devicechange", refresh);
      void refresh();
      return api.sources();
    })
      .catch((): RecordingSourcesReply => ({ kind: "error", reason: "capture" }))
      .then((next) => {
        if (!live || !next) return;
        setReply(next);
        // Picked once, when the list arrives: the first display or window, else
        // nothing. Never a camera, which a preview would switch on unasked.
        const first = next.kind === "sources" ? next.sources[0]?.id : next.kind === "system-picker" ? "picker" : undefined;
        if (first) setPicked(current => current || first);
      });
    return () => {
      live = false;
      navigator.mediaDevices.removeEventListener("devicechange", refresh);
    };
  }, []);

  const microphones = devices.filter(d => permissions?.microphone && d.kind === "audioinput");
  const cameras = devices.filter(d => permissions?.camera && d.kind === "videoinput");
  const sources: RecordingSource[] = reply?.kind === "sources" ? [...reply.sources] : [];
  if (reply?.kind === "system-picker") sources.push({ id: "picker", kind: "picker", name: t("recording.system_source") });
  cameras.forEach((d, i) => sources.push({
    id: d.deviceId, kind: "camera", name: d.label || t("recording.camera_number", { number: i + 1 }),
  }));
  // Nothing to record a picture from: Video is held off.
  const noVideo = reply !== null && sources.length === 0;
  const videoOn = videoEnabled && !noVideo;
  // No picture: the microphone alone, finished as MP3.
  const audioOnly = reply !== null && !videoOn;
  const source = videoOn ? sources.find((candidate) => candidate.id === picked) : undefined;

  // Default the microphone selector to the first available device so toggling
  // the switch on starts metering immediately without an extra pick.
  const activeMicId = microphone || microphones[0]?.deviceId || "";
  const micPermitted = permissions?.microphone === true;
  // Without video the microphone is held on: it is all that recording has.
  const micOn = micEnabled || audioOnly;
  const missingMic = micOn && (!!activeMicId ? !microphones.some(d => d.deviceId === activeMicId) : true);
  const micActive = micOn && micPermitted && !missingMic;
  const micSwitchDisabled = audioOnly || !micPermitted || (!microphones.length && !micEnabled);
  // System audio comes with a display or window capture only: no API gives it alone.
  const capturesScreen = source?.kind === "display" || source?.kind === "window" || source?.kind === "picker";
  const systemAudioActive = capturesScreen && systemAudio;
  const canStart = reply !== null && !missingMic && (audioOnly ? micActive : source !== undefined);
  const placing = placeOnTimeline && composition !== null;
  const playing = placing && previewShowsTimeline && playTimeline;
  const compositionName = composition
    ? timelineTabLabel(summary, composition.id, ordinals, t("dock_workspace.panels.timeline"), (key, values) => t(key, values))
    : "";

  const micOptions = [
    ...(missingMic && activeMicId ? [{ value: activeMicId, label: t("recording.mic_unavailable"), disabled: true }] : []),
    ...microphones.map((d, i) => ({
      value: d.deviceId, label: d.label || t("recording.mic_number", { number: i + 1 }),
    })),
  ];

  const toggleMic = (checked: boolean): void => {
    setMicEnabled(checked);
    if (checked && !microphone && microphones[0]) setMicrophone(microphones[0].deviceId);
  };

  const start = (): void => {
    if (!canStart || starting) return;
    const destination: RecordingDestination | null = placing ? {
      compositionId: composition.id, compositionName, startUs,
      timecode: formatTimecode(startUs, composition.fps_num, composition.fps_den),
      playTimeline: playing,
    } : null;
    const placed = destination ? { destination } : {};
    if (audioOnly) {
      setStarting({
        sourceId: null, name, audioOnly: true, microphoneId: activeMicId, systemAudio: false,
        sourceName: micOptions.find(option => option.value === activeMicId)?.label ?? t("recording.microphone"),
        ...placed,
      });
      return;
    }
    if (!source) return;
    setStarting({
      sourceId: source.kind === "camera" || source.kind === "picker" ? null : source.id,
      sourceName: source.kind === "picker" ? null : sourceLabel(source, t), name,
      ...(source.kind === "camera" ? { cameraId: source.id } : {}),
      ...(micActive && activeMicId ? { microphoneId: activeMicId } : {}),
      systemAudio: systemAudioActive,
      ...placed,
    });
  };
  const openSettings = (): void => {
    closeRecordingPrompt();
    requestSettings("recording");
  };

  const iconFor = (kind: RecordingSource["kind"]) =>
    kind === "camera" ? CameraIcon : kind === "window" ? AppWindowIcon : MonitorIcon;

  const row = (item: RecordingSource) => {
    const label = sourceLabel(item, t);
    return (
      <Radio.Root key={item.id} value={item.id} className="recording-source" title={item.label ? `${label} · ${item.label}` : label}>
        <span className="recording-source-icon" aria-hidden="true">
          <AppIcon icon={iconFor(item.kind)} size="body" />
        </span>
        <span className="recording-source-name">{label}</span>
        {item.label && <span className="recording-source-detail">{item.label}</span>}
      </Radio.Root>
    );
  };

  const group = (kind: RecordingSource["kind"]) => {
    const items = sources.filter((item) => item.kind === kind);
    if (kind === "camera" && permissions && !permissions.camera && reply !== null) {
      return (
        <div className="recording-group">
          <span className="recording-list-heading" aria-hidden="true">{t("recording.kind_cameras")}</span>
          <div className="recording-inline-denied">
            <AppIcon icon={AlertCircleIcon} size="caption" aria-hidden />
            <span>{t("recording.camera_denied")}</span>
          </div>
        </div>
      );
    }
    if (items.length === 0) return null;
    return (
      <div className="recording-group">
        {kind !== "picker" && (
          <span className="recording-list-heading" aria-hidden="true">{t(`recording.kind_${kind}s`)}</span>
        )}
        {items.map(row)}
      </div>
    );
  };


  const previewEmpty = reply === null || !source || source.kind === "picker";
  // Said only when no error or camera notice already says why.
  const noVideoNotice = noVideo && reply?.kind === "sources" && permissions?.camera !== false;
  const timelineNote = composition === null
    ? t("recording.place_no_composition")
    // LANDMINE — Windows system sound capture leaves out the recording app's
    // own output, so there the timeline's sound never reaches the take.
    : playing && systemAudioActive && rendererOS !== "windows" ? t("recording.timeline_sound_note") : null;

  return (
    <AppDialog
      title={t("recording.title")}
      onClose={closeRecordingPrompt}
      panelClassName="new-project-panel recording-panel"
    >
      {reply?.kind === "error" && (
        <p className="new-project-error">{t(`recording.failure_${reply.reason.replace(/-/g, "_")}`)}</p>
      )}
      <div className="recording-video-card">
        <div className="recording-video-header">
          <div className="recording-video-control">
            <span className="recording-video-label">
              <AppIcon icon={videoOn ? VideoIcon : VideoOffIcon} size="body" aria-hidden />
              <span>{t("recording.video")}</span>
            </span>
            <AppSwitch
              checked={videoOn}
              disabled={reply === null || noVideo}
              onCheckedChange={setVideoEnabled}
              ariaLabel={t("recording.video")}
            />
          </div>
          {capturesScreen && (
            /* System audio comes only with a display or window capture. */
            <div className="recording-system-audio" title={t("recording.system_audio_hint")}>
              <span className="recording-video-label">
                <AppIcon icon={systemAudioActive ? Volume2Icon : VolumeXIcon} size="body" aria-hidden />
                <span>{t("recording.system_audio")}</span>
              </span>
              <AppSwitch
                checked={systemAudioActive}
                onCheckedChange={setSystemAudio}
                ariaLabel={t("recording.system_audio")}
              />
            </div>
          )}
        </div>
        <div className="recording-picker">
          <RadioGroup
            className="recording-list"
            value={picked}
            disabled={audioOnly}
            aria-label={t("recording.source")}
            onValueChange={(next) => setPicked(next as string)}
          >
            {reply === null ? (
              <div className="recording-list-loading">
                <span className="recording-preview-loading is-inline" role="status" aria-label={t("recording.loading")} />
                <span>{t("recording.loading")}</span>
              </div>
            ) : (
              <>
                {noVideoNotice && (
                  <div className="recording-inline-denied">
                    <AppIcon icon={AlertCircleIcon} size="caption" aria-hidden />
                    <span>{t("recording.no_video_sources")}</span>
                  </div>
                )}
                {group("display")}
                {group("picker")}
                {group("camera")}
                {group("window")}
              </>
            )}
          </RadioGroup>
          <div className={`recording-preview${previewEmpty ? " is-empty" : ""}`}>
            {source?.kind === "picker" && (
              <div className="recording-preview-empty">
                <AppIcon icon={ScreenShareIcon} size="display" aria-hidden />
                <span>{t("recording.system_picker")}</span>
              </div>
            )}
            {audioOnly && (
              <div className="recording-preview-empty">
                <AppIcon icon={MicIcon} size="display" aria-hidden />
                <span>{t("recording.audio_only_preview")}</span>
              </div>
            )}
            {source && source.kind !== "picker" && !starting && (
              <SourcePreview key={source.id} sourceId={source.id} camera={source.kind === "camera"} gate={previewGate} />
            )}
          </div>
        </div>
      </div>

      <div className="recording-fields">
        <div className="recording-audio-card">
          <div className="recording-form-row is-top">
            <span className="recording-form-label">
              <AppIcon icon={micActive ? MicIcon : MicOffIcon} size="body" aria-hidden />
              <span>{t("recording.microphone")}</span>
            </span>
            <div className="recording-form-field">
              <div className="recording-mic-controls">
                <AppSwitch
                  checked={micOn && micPermitted}
                  disabled={micSwitchDisabled}
                  onCheckedChange={toggleMic}
                  ariaLabel={t("recording.microphone")}
                />
                <AppSelect
                  className="recording-mic-select"
                  popupClassName="recording-mic-select-popup"
                  ariaLabel={t("recording.microphone_device")}
                  disabled={!micOn || !micPermitted || micOptions.length === 0}
                  value={activeMicId}
                  placeholder={permissions && !permissions.microphone ? t("recording.audio_off") : t("recording.mic_none")}
                  onValueChange={setMicrophone}
                  options={micOptions}
                />
              </div>
              <div className="recording-mic-sub">
                {permissions && !permissions.microphone ? (
                  <span className="recording-field-hint">{t("recording.mic_denied")}</span>
                ) : micActive && activeMicId && !starting ? (
                  <MicrophoneLevel key={activeMicId} deviceId={activeMicId} />
                ) : missingMic ? (
                  <div className="recording-field-error">
                    <AppIcon icon={AlertCircleIcon} size="caption" aria-hidden />
                    <span>{t("recording.mic_unavailable")}</span>
                  </div>
                ) : (
                  <div className="recording-meter-row" aria-hidden="true">
                    <div className="recording-meter-track is-idle" />
                    <span className="recording-meter-db">{t("recording.audio_off")}</span>
                  </div>
                )}
              </div>
            </div>
          </div>

        </div>

        {/* The take as a clip on a fresh top track; the two switches share one column. */}
        <div className="recording-timeline-card">
          <div className="recording-form-row is-top">
            <span className="recording-form-label">
              <AppIcon icon={TextAlignStartIcon} size="body" aria-hidden />
              <span>{t("recording.timeline")}</span>
            </span>
            <div className="recording-form-field">
              <div className="recording-timeline-row">
                <span className="recording-timeline-switch" title={composition ? t("recording.place_hint") : t("recording.place_no_composition")}>
                  <AppSwitch
                    checked={placing}
                    disabled={composition === null}
                    onCheckedChange={setPlaceOnTimeline}
                    ariaLabel={t("recording.place_on_timeline")}
                  />
                  <span className="recording-timeline-switch-label" aria-hidden="true" data-disabled={composition === null || undefined}>
                    {t("recording.place_on_timeline")}
                  </span>
                </span>
                {composition && (
                  <span className="recording-destination" data-disabled={!placing || undefined}>
                    <span className="recording-destination-name" title={compositionName}>{compositionName}</span>
                    <AppTimecodeField
                      className="recording-destination-time"
                      valueUs={startUs}
                      fpsNum={composition.fps_num}
                      fpsDen={composition.fps_den}
                      disabled={!placing}
                      onCommit={setStartUs}
                      onValueChange={setStartUs}
                      ariaLabel={t("recording.start_time")}
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      className="recording-destination-reset"
                      disabled={!placing}
                      title={t("recording.to_playhead_hint")}
                      onClick={() => setStartUs(playheadStartUs(composition))}
                    >
                      <AppIcon icon={CrosshairIcon} size="caption" aria-hidden />
                      {t("recording.to_playhead")}
                    </Button>
                  </span>
                )}
              </div>
              <div className="recording-timeline-row">
                <span className="recording-timeline-switch" title={placing && !previewShowsTimeline ? t("recording.play_timeline_other_preview") : undefined}>
                  <AppSwitch
                    checked={playing}
                    disabled={!placing || !previewShowsTimeline}
                    onCheckedChange={setPlayTimeline}
                    ariaLabel={t("recording.play_timeline")}
                  />
                  <span className="recording-timeline-switch-label" aria-hidden="true" data-disabled={!placing || !previewShowsTimeline || undefined}>
                    {t("recording.play_timeline")}
                  </span>
                </span>
              </div>
              {timelineNote && (
                <span className={`recording-field-hint${composition ? " recording-timeline-warning" : ""}`} role="note">{timelineNote}</span>
              )}
            </div>
          </div>
        </div>

        <label className="recording-form-row recording-name">
          <span className="recording-form-label">{t("recording.name")}</span>
          <AppInput
            className="recording-name-input"
            value={name}
            placeholder={t("recording.name_placeholder")}
            ariaLabel={t("recording.name")}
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
      </div>

      <div className="recording-meta-bar">
        <span>
          {audioOnly ? t("recording.summary_audio") : t("recording.summary", {
            size: t(`recording.size_${settings.size}`),
            fps: settings.fps,
            quality: t(`recording.quality_${settings.quality}`),
          })}
          {settings.countdown > 0 && ` · ${t("recording.summary_countdown", { seconds: settings.countdown })}`}
        </span>
        {stopKey ? (
          <span className="recording-meta-shortcut">
            <span>{t("recording.stop_shortcut_label")}</span>
            <kbd className="recording-kbd">{resolveAccelerator(stopKey)}</kbd>
          </span>
        ) : (
          <span>{t("recording.stop_unavailable")}</span>
        )}
      </div>

      <footer className="new-project-actions">
        <Button variant="outline" size="lg" className="recording-settings-link" onClick={openSettings}>
          <AppIcon icon={SettingsIcon} size="body" aria-hidden />
          {t("recording.open_settings")}
        </Button>
        <Button size="lg" onClick={closeRecordingPrompt}>
          {t("recording.cancel")}
        </Button>
        <Button variant="default" size="lg" disabled={!canStart || !!starting} onClick={start}>
          {t("recording.start")}
        </Button>
      </footer>
    </AppDialog>
  );
}
