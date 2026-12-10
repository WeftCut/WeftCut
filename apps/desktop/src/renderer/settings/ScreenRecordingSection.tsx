import { useTranslation } from "react-i18next";

import { AppSelect } from "../components/AppSelect";
import { AppSwitch } from "../components/AppSwitch";
import {
  SCREEN_RECORDING_FPS,
  SCREEN_RECORDING_QUALITIES,
  SCREEN_RECORDING_SIZES,
  SCREEN_RECORDING_STOP_SHORTCUT,
  type ScreenRecordingSettings,
} from "../../shared/screenRecording";
import { floatControlAvailable, stopShortcutLabel } from "../screenRecording/labels";
import { setAppSettings, useScreenRecordingSettings } from "./appSettingsStore";

/// Settings → Recording: how every screen recording is made. What is recorded
/// is not here: the source is picked each time a recording starts. A change
/// applies to the next recording.
export function ScreenRecordingSection({ onError }: { onError: (msg: string) => void }) {
  const { t } = useTranslation();
  const settings = useScreenRecordingSettings();
  const change = (patch: Partial<ScreenRecordingSettings>): void => {
    onError("");
    void setAppSettings({ screen_recording: patch }).catch((e: unknown) => onError(String(e)));
  };

  return (
    <section className="settings-section">
      <h3>{t("screen_recording.settings_heading")}</h3>
      <div className="settings-control-row">
        <span className="settings-toggle-label">{t("screen_recording.size")}</span>
        <AppSelect
          className="settings-select"
          value={settings.size}
          ariaLabel={t("screen_recording.size")}
          onValueChange={(size) => change({ size: size as ScreenRecordingSettings["size"] })}
          options={SCREEN_RECORDING_SIZES.map((size) => ({ value: size, label: t(`screen_recording.size_${size}`) }))}
        />
      </div>
      <p className="settings-toggle-hint">{t("screen_recording.size_hint")}</p>
      <div className="settings-control-row">
        <span className="settings-toggle-label">{t("screen_recording.frame_rate")}</span>
        <AppSelect
          className="settings-select"
          value={String(settings.fps)}
          ariaLabel={t("screen_recording.frame_rate")}
          onValueChange={(fps) => change({ fps: Number(fps) as ScreenRecordingSettings["fps"] })}
          options={SCREEN_RECORDING_FPS.map((fps) => ({ value: String(fps), label: t("screen_recording.fps", { fps }) }))}
        />
      </div>
      <div className="settings-control-row">
        <span className="settings-toggle-label">{t("screen_recording.quality")}</span>
        <AppSelect
          className="settings-select"
          value={settings.quality}
          ariaLabel={t("screen_recording.quality")}
          onValueChange={(quality) => change({ quality: quality as ScreenRecordingSettings["quality"] })}
          options={SCREEN_RECORDING_QUALITIES.map((quality) => ({ value: quality, label: t(`screen_recording.quality_${quality}`) }))}
        />
      </div>
      <p className="settings-toggle-hint">{t("screen_recording.quality_hint")}</p>
      <label className="settings-toggle-row">
        <AppSwitch checked={settings.minimize} onCheckedChange={(minimize) => change({ minimize })} />
        <span>
          <span className="settings-toggle-label">{t("screen_recording.minimize")}</span>
          <span className="settings-toggle-hint">{t("screen_recording.minimize_hint")}</span>
        </span>
      </label>
      {floatControlAvailable && (
        <label className="settings-toggle-row">
          <AppSwitch checked={settings.float_control} onCheckedChange={(float_control) => change({ float_control })} />
          <span>
            <span className="settings-toggle-label">{t("screen_recording.float_control")}</span>
            <span className="settings-toggle-hint">{t("screen_recording.float_control_hint")}</span>
          </span>
        </label>
      )}
      <div className="settings-control-row">
        <span className="settings-toggle-label">{t("screen_recording.stop_shortcut")}</span>
        <kbd className="screen-recording-key">{stopShortcutLabel(SCREEN_RECORDING_STOP_SHORTCUT)}</kbd>
      </div>
      <p className="settings-toggle-hint">{t("screen_recording.stop_shortcut_hint")}</p>
    </section>
  );
}
