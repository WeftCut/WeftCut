import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { VideoOffIcon } from "lucide-react";
import { AppIcon } from "@/components/AppIcon";

// Small and slow: the preview fills a corner of the prompt.
const PREVIEW_CONSTRAINTS: MediaTrackConstraints = { height: { max: 360 }, frameRate: { max: 10 } };
/// Arrow keys run through the list; only the source they rest on is captured.
const SETTLE_MS = 150;
/// A capture that has shown nothing this long after it opened is said to have no preview.
const FIRST_PICTURE_MS = 3000;
/// A picture usually comes within this; the spinner shows only for a slower one, so a quick pick never flashes it.
const SPINNER_DELAY_MS = 300;

/// The picked source, live: a capture of that one source, opened when it is
/// picked and closed when another is. Mounted per source (`key`), so each
/// mount opens one capture. `gate` puts the captures of one prompt in a row:
/// main answers one capture request per window at a time.
export function SourcePreview({ sourceId, camera, gate }: { sourceId: string; camera: boolean; gate: RefObject<Promise<void>> }) {
  const { t } = useTranslation();
  const video = useRef<HTMLVideoElement>(null);
  const [shown, setShown] = useState<boolean | null>(null);
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    const element = video.current;
    let live = true;
    let stream: MediaStream | null = null;
    let late: number | undefined;
    const spinner = window.setTimeout(() => setSlow(true), SPINNER_DELAY_MS);
    const open = async (): Promise<void> => {
      if (!live) return;
      try {
        if (!camera && !(await window.api.recording.preview(sourceId))) throw new Error("preview refused");
        // An armed display request must consume its grant even if the selection changed.
        const opened = camera
          ? await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: sourceId }, height: { ideal: 360 } } })
          : await navigator.mediaDevices.getDisplayMedia({ video: PREVIEW_CONSTRAINTS, audio: false });
        if (!live) {
          for (const track of opened.getTracks()) track.stop();
          return;
        }
        stream = opened;
        if (element) element.srcObject = opened;
        late = window.setTimeout(() => setShown((now) => now ?? false), FIRST_PICTURE_MS);
      } catch {
        if (live) setShown(false);
      }
    };
    const settle = window.setTimeout(() => {
      gate.current = gate.current.then(open);
    }, SETTLE_MS);
    return () => {
      live = false;
      window.clearTimeout(settle);
      window.clearTimeout(spinner);
      window.clearTimeout(late);
      if (stream) for (const track of stream.getTracks()) track.stop();
      if (element) element.srcObject = null;
    };
  }, [sourceId, camera, gate]);

  return (
    <>
      <video
        ref={video}
        muted
        autoPlay
        playsInline
        disablePictureInPicture
        tabIndex={-1}
        aria-hidden="true"
        hidden={shown === false}
        onPlaying={() => setShown(true)}
      />
      {shown === null && slow && (
        <span className="recording-preview-loading" role="status" aria-label={t("recording.preview_loading")} />
      )}
      {shown === false && (
        <div className="recording-preview-empty">
          <AppIcon icon={VideoOffIcon} size="display" aria-hidden />
          <span>{t("recording.preview_none")}</span>
        </div>
      )}
    </>
  );
}
