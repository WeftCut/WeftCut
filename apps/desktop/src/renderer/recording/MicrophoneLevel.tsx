import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircleIcon } from "lucide-react";
import { AppIcon } from "@/components/AppIcon";

const FLOOR_DB = -60;
const CLIP_DB = -4;

export function MicrophoneLevel({ deviceId }: { deviceId: string }) {
  const { t } = useTranslation();
  const meter = useRef<HTMLDivElement>(null);
  const shade = useRef<HTMLDivElement>(null);
  const readout = useRef<HTMLSpanElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let closed = false;
    let stream: MediaStream | undefined;
    let context: AudioContext | undefined;
    let frame = 0;
    let level = FLOOR_DB;
    const release = () => {
      closed = true;
      cancelAnimationFrame(frame);
      stream?.getTracks().forEach(track => track.stop());
      if (context?.state !== "closed") void context?.close();
    };
    const open = async () => {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: deviceId } } });
      if (closed) return release();
      context = new AudioContext();
      const analyser = context.createAnalyser();
      context.createMediaStreamSource(stream).connect(analyser);
      const data = new Float32Array(analyser.fftSize);
      let last = performance.now();
      const update = (now: number) => {
        analyser.getFloatTimeDomainData(data);
        let peak = 0;
        for (const sample of data) peak = Math.max(peak, Math.abs(sample));
        // Let short peaks decay at 60 dB/s so a syllable stays visible.
        level = Math.max(FLOOR_DB, Math.min(0, Math.max(20 * Math.log10(peak), level - (now - last) * 0.06)));
        const rounded = Math.round(level);
        const pct = ((level - FLOOR_DB) / -FLOOR_DB) * 100;
        if (meter.current) meter.current.setAttribute("aria-valuenow", String(rounded));
        if (shade.current) shade.current.style.width = `${Math.max(0, 100 - pct).toFixed(1)}%`;
        if (readout.current) {
          readout.current.textContent = rounded <= FLOOR_DB + 1 ? "-∞ dB" : `${rounded} dB`;
          readout.current.classList.toggle("is-clip", rounded >= CLIP_DB);
        }
        last = now;
        frame = requestAnimationFrame(update);
      };
      frame = requestAnimationFrame(update);
    };
    void open().catch(() => {
      if (!closed) setFailed(true);
      release();
    });
    return release;
  }, [deviceId]);

  if (failed) {
    return (
      <div className="recording-field-error">
        <AppIcon icon={AlertCircleIcon} size="caption" aria-hidden />
        <span>{t("recording.mic_unavailable")}</span>
      </div>
    );
  }

  return (
    <div
      ref={meter}
      className="recording-meter-row"
      role="meter"
      aria-label={t("recording.mic_level")}
      aria-valuemin={FLOOR_DB}
      aria-valuemax={0}
      aria-valuenow={FLOOR_DB}
    >
      <div className="recording-meter-track" aria-hidden="true">
        <div ref={shade} className="recording-meter-shade" />
      </div>
      <span ref={readout} className="recording-meter-db" aria-hidden="true">-∞ dB</span>
    </div>
  );
}
