import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { TACK_BODY_LIMIT } from "../../shared/agent-activity";
import { AppFloat } from "../components/AppFloat";
import { getCommand } from "../commands/registry";
import { formatTimecode } from "../frames";
import { useProjectStore } from "../state/projectStore";
import { useAgentActivity } from "./activityStore";
import { selectTack } from "./reviewFocus";
import { createUserTack } from "./tackActions";
import { closeTackCompose, setTackComposeText, useTackComposeStore } from "./tackCompose";

/// Focus a tack once the activity snapshot lists it: the create answers
/// before the delta carrying the tack lands, and `selectTack` needs it listed.
function selectWhenListed(id: string): void {
  const listed = () => useAgentActivity.getState().snapshot?.tacks.some((x) => x.id === id) ?? false;
  if (listed()) return selectTack(id);
  const stop = useAgentActivity.subscribe(() => {
    if (!listed()) return;
    stop();
    selectTack(id);
  });
}

/// The user's new tack (ADR 0185) as a card beside the range it will cover
/// (ADR 0191): the editor stays usable while it is open, so the user can play
/// the range or pick it again (`N`) without losing what they wrote. Rendered by
/// App so the command works with every panel closed. Escape and ✕ drop the
/// draft. On success the tack is focused in the Tacks tab, where its
/// conversation goes on.
export function TackComposeCard() {
  const { t } = useTranslation();
  const place = useTackComposeStore((s) => s.place);
  const text = useTackComposeStore((s) => s.text);
  const anchor = useTackComposeStore((s) => s.anchor);
  const composition = useProjectStore((s) => (place ? s.summary?.compositions[place.compositionId] ?? null : null));
  const [saving, setSaving] = useState(false);
  const textRef = useRef<HTMLTextAreaElement | null>(null);

  // Picking the place again (`N`) hands the keyboard back to the words.
  const placeKey = place === null ? null : `${place.compositionId}:${place.tUs}:${place.endTUs ?? ""}`;
  useEffect(() => {
    if (placeKey !== null) textRef.current?.focus({ preventScroll: true });
  }, [placeKey]);

  if (place === null) return null;

  const canConfirm = text.trim() !== "" && !saving;
  const at = composition
    ? formatTimecode(place.tUs, composition.fps_num, composition.fps_den) +
      (place.endTUs === null ? "" : ` – ${formatTimecode(place.endTUs, composition.fps_num, composition.fps_den)}`)
    : "—";

  const submit = async () => {
    if (!canConfirm) return;
    setSaving(true);
    const id = await createUserTack({ composition_id: place.compositionId, t_us: place.tUs, end_t_us: place.endTUs, text });
    setSaving(false);
    // The refusal is on the status bar; keep what the user wrote.
    if (id === null) return;
    closeTackCompose();
    selectWhenListed(id);
    void getCommand("openAgentPanel")?.run();
  };

  return (
    <AppFloat
      title={t("tacks.compose.title")}
      anchor={anchor}
      boundary={anchor?.closest(".timeline-shell")}
      placeKey={placeKey ?? undefined}
      onClose={saving ? undefined : closeTackCompose}
      data-testid="tack-compose"
    >
      <label className="new-project-row">
        <span className="tabular-nums" data-testid="tack-compose-place">
          {t(place.endTUs === null ? "tacks.compose.at_point" : "tacks.compose.at_range", { time: at })}
        </span>
        <textarea
          ref={textRef}
          className="app-input resize-y"
          data-testid="tack-compose-text"
          value={text}
          rows={4}
          maxLength={TACK_BODY_LIMIT}
          placeholder={t("tacks.compose.placeholder")}
          aria-label={t("tacks.compose.title")}
          onChange={(e) => setTackComposeText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && canConfirm) {
              e.preventDefault();
              void submit();
            }
          }}
        />
      </label>
      <p className="new-project-hint">{t("tacks.compose.hint")}</p>
      <footer className="new-project-actions">
        <Button variant="default" size="lg" disabled={!canConfirm} onClick={() => void submit()}>
          {t("tacks.compose.confirm")}
        </Button>
      </footer>
    </AppFloat>
  );
}
