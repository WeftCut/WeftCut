import { isSubmitKey, submitKeyLabel } from "../shortcuts/match";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { TACK_BODY_LIMIT } from "../../shared/agent-activity";
import { AppFloat } from "../components/AppFloat";
import { AppTimecodeField } from "../components/AppTimecodeField";
import { getCommand } from "../commands/registry";
import { useProjectStore } from "../state/projectStore";
import { useAgentActivity } from "./activityStore";
import { selectTack } from "./reviewFocus";
import { createUserTack } from "./tackActions";
import { closeTackCompose, setTackComposeEnd, setTackComposeText, useTackComposeStore } from "./tackCompose";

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
/// the range or move its ends without losing what they wrote; `N` again starts
/// a new draft in its place. Rendered by
/// App so the command works with every panel closed. Escape and ✕ drop the
/// draft. On success the tack is focused in the Tacks tab, where its
/// conversation goes on. The range's two ends are typed here as timecodes or
/// dragged by their grips on the timeline (`timeline/TackMarks`); either moves
/// the range without moving the card.
export function TackComposeCard() {
  const { t } = useTranslation();
  const place = useTackComposeStore((s) => s.place);
  const pick = useTackComposeStore((s) => s.pick);
  const toWords = useTackComposeStore((s) => s.toWords);
  const text = useTackComposeStore((s) => s.text);
  const anchor = useTackComposeStore((s) => s.anchor);
  const composition = useProjectStore((s) => (place ? s.summary?.compositions[place.compositionId] ?? null : null));
  const [saving, setSaving] = useState(false);
  const textRef = useRef<HTMLTextAreaElement | null>(null);
  // Each end's time when its field took the focus, and a count that redraws
  // a field from the place (below).
  const focusedAt = useRef<Record<"start" | "end", number | null>>({ start: null, end: null });
  const [redraw, setRedraw] = useState<Record<"start" | "end", number>>({ start: 0, end: 0 });

  // Picking the place again (`N`) hands the keyboard back to the words, and so
  // does letting go of an end's grip.
  const placeKey = place === null ? null : pick;
  useEffect(() => {
    if (placeKey !== null) textRef.current?.focus({ preventScroll: true });
  }, [placeKey, toWords]);

  if (place === null) return null;

  const canConfirm = text.trim() !== "" && !saving;
  const endOf = (end: "start" | "end"): number => (end === "start" ? place.tUs : place.endTUs ?? place.tUs);
  // A field commits whenever it loses the focus, typed in or not. A commit of
  // the time it was focused at is no edit: the place stays, so a grip dragged
  // while the field held the focus keeps what it did, and the field, which
  // shows no change while focused, is drawn again from the place.
  const commitEnd = (end: "start" | "end") => (us: number) => {
    const before = focusedAt.current[end];
    focusedAt.current[end] = null;
    if (us !== before) setTackComposeEnd(end, us);
    else if (us !== endOf(end)) setRedraw((r) => ({ ...r, [end]: r[end] + 1 }));
  };
  const endField = (end: "start" | "end") => (
    <span
      data-testid={`tack-compose-${end}`}
      onFocusCapture={() => {
        if (focusedAt.current[end] === null) focusedAt.current[end] = endOf(end);
      }}
    >
      <AppTimecodeField
        key={redraw[end]}
        valueUs={endOf(end)}
        fpsNum={composition?.fps_num ?? 30}
        fpsDen={composition?.fps_den ?? 1}
        ariaLabel={t(end === "start" ? "tacks.compose.start" : "tacks.compose.end")}
        onCommit={commitEnd(end)}
        // Escape reverts without a commit; the next focus starts afresh.
        onCancel={() => {
          focusedAt.current[end] = null;
        }}
      />
    </span>
  );

  const submit = async () => {
    if (!canConfirm) return;
    setSaving(true);
    const fromRange = useTackComposeStore.getState().fromRange;
    const id = await createUserTack({
      composition_id: place.compositionId, t_us: place.tUs, end_t_us: place.endTUs, text,
      ...(fromRange !== null ? { from_range: fromRange } : {}),
    });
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
      <div className="tack-compose-range" role="group" aria-label={t("tacks.compose.range")}>
        {endField("start")}
        <span aria-hidden="true">–</span>
        {endField("end")}
      </div>
      <label className="new-project-row">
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
            if (isSubmitKey(e.nativeEvent)) {
              e.preventDefault();
              void submit();
            }
          }}
        />
      </label>
      <p className="new-project-hint">{t("tacks.compose.hint")}</p>
      <footer className="new-project-actions">
        <span className="tack-compose-key" aria-hidden="true">{submitKeyLabel()}</span>
        <Button variant="default" size="lg" disabled={!canConfirm} aria-keyshortcuts="Control+Enter Meta+Enter" onClick={() => void submit()}>
          {t("tacks.compose.confirm")}
        </Button>
      </footer>
    </AppFloat>
  );
}
