import { useTranslation } from "react-i18next";

import { AppSelect } from "../components/AppSelect";
import { AppSwitch } from "../components/AppSwitch";
import {
  RECORDING_COUNTDOWNS,
  RECORDING_FPS,
  RECORDING_QUALITIES,
  RECORDING_SIZES,
  type RecordingSettings,
} from "../../shared/recording";
import { resolveAccelerator } from "../shortcuts/match";
import { floatControlAvailable } from "../recording/labels";
import { setAppSettings, useRecordingSettings } from "./appSettingsStore";

/// Settings → Recording: how every recording is made. What is recorded is not
/// here: the source is picked each time a recording starts. A change applies to
/// the next recording.
export function RecordingSection({ onError, stopKey }: { stopKey?: string | undefined; onError: (msg: string) => void }) {
  const { t } = useTranslation();
  const settings = useRecordingSettings();
  const change = (patch: Partial<RecordingSettings>): void => {
    onError("");
    void setAppSettings({ recording: patch }).catch((e: unknown) => onError(String(e)));
  };

  return (
    <section className="settings-section">
      <h3>{t("recording.settings_heading")}</h3>
      <div className="settings-control-row">
        <span className="settings-toggle-label">{t("recording.size")}</span>
        <AppSelect
          className="settings-select"
          value={settings.size}
          ariaLabel={t("recording.size")}
          onValueChange={(size) => change({ size: size as RecordingSettings["size"] })}
          options={RECORDING_SIZES.map((size) => ({ value: size, label: t(`recording.size_${size}`) }))}
        />
      </div>
      <p className="settings-toggle-hint">{t("recording.size_hint")}</p>
      <div className="settings-control-row">
        <span className="settings-toggle-label">{t("recording.frame_rate")}</span>
        <AppSelect
          className="settings-select"
          value={String(settings.fps)}
          ariaLabel={t("recording.frame_rate")}
          onValueChange={(fps) => change({ fps: Number(fps) as RecordingSettings["fps"] })}
          options={RECORDING_FPS.map((fps) => ({ value: String(fps), label: t("recording.fps", { fps }) }))}
        />
      </div>
      <div className="settings-control-row">
        <span className="settings-toggle-label">{t("recording.quality")}</span>
        <AppSelect
          className="settings-select"
          value={settings.quality}
          ariaLabel={t("recording.quality")}
          onValueChange={(quality) => change({ quality: quality as RecordingSettings["quality"] })}
          options={RECORDING_QUALITIES.map((quality) => ({ value: quality, label: t(`recording.quality_${quality}`) }))}
        />
      </div>
      <p className="settings-toggle-hint">{t("recording.quality_hint")}</p>
      <div className="settings-control-row">
        <span className="settings-toggle-label">{t("recording.countdown")}</span>
        <AppSelect
          className="settings-select"
          value={String(settings.countdown)}
          ariaLabel={t("recording.countdown")}
          onValueChange={(countdown) => change({ countdown: Number(countdown) as RecordingSettings["countdown"] })}
          options={RECORDING_COUNTDOWNS.map((seconds) => ({
            value: String(seconds),
            label: seconds === 0 ? t("recording.countdown_off") : t("recording.countdown_seconds", { seconds }),
          }))}
        />
      </div>
      <p className="settings-toggle-hint">{t("recording.countdown_hint")}</p>
      <label className="settings-toggle-row">
        <AppSwitch checked={settings.minimize} onCheckedChange={(minimize) => change({ minimize })} />
        <span>
          <span className="settings-toggle-label">{t("recording.minimize")}</span>
          <span className="settings-toggle-hint">{t("recording.minimize_hint")}</span>
        </span>
      </label>
      {floatControlAvailable && (
        <label className="settings-toggle-row">
          <AppSwitch checked={settings.float_control} onCheckedChange={(float_control) => change({ float_control })} />
          <span>
            <span className="settings-toggle-label">{t("recording.float_control")}</span>
            <span className="settings-toggle-hint">{t("recording.float_control_hint")}</span>
          </span>
        </label>
      )}
      {/* A fact, not a setting: plain text, so it does not read as something to change here. */}
      <p className="settings-toggle-hint">
        {stopKey ? t("recording.stop_shortcut_note", { keys: resolveAccelerator(stopKey) }) : t("recording.stop_unavailable")}
      </p>
    </section>
  );
}
