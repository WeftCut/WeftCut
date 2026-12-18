import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

export function MicrophoneLevel({ deviceId }: { deviceId: string }) {
  const { t } = useTranslation();
  const meter = useRef<HTMLMeterElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let closed = false;
    let stream: MediaStream | undefined;
    let context: AudioContext | undefined;
    let frame = 0;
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
        if (meter.current) meter.current.value = Math.max(-60, 20 * Math.log10(peak), meter.current.value - (now - last) * 0.06);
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
  return failed ? <span className="new-project-error">{t("screen_recording.mic_unavailable")}</span>
    : <meter ref={meter} min={-60} max={0} value={-60} aria-label={t("screen_recording.mic_level")} />;
}
