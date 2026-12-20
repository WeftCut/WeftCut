// The editor's half of `project://ui` and `show_walkthrough`
// (`main/mcp/editorUi.ts`): it answers main's asks, and draws the walkthrough
// an agent sent — a mark around what the step points at and a card beside it.
// The mark takes no pointer events and the card is an `AppFloat` (ADR 0191),
// so the user works the app under both.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  EDITOR_UI_ANSWER,
  EDITOR_UI_ASK_EVENT,
  type EditorUiAnswerMessage,
  type EditorUiAsk,
  type EditorUiAskMessage,
  type EditorUiRefusal,
  type EditorUiReport,
  type WalkthroughShown,
  type WalkthroughStep,
} from "../../shared/editorUi";
import type { PanelKind } from "../../shared/panelKinds";
import { listen } from "../bridge/events";
import { invokeRaw } from "../bridge/ipc";
import { AppFloat, followAnchor } from "../components/AppFloat";
import { useAllEffectiveBindings } from "../shortcuts/bindings-context";
import { subscribeCommandRuns } from "../shortcuts/useShortcuts";
import { useProjectStore } from "../state/projectStore";
import { resolveAnchor, resolveSteps, type AnchorContext, type ResolvedAnchor } from "./anchors";
import { editorUiReport } from "./uiReport";
import {
  dismissWalkthrough,
  nextWalkthroughStep,
  previousWalkthroughStep,
  showWalkthrough,
  toggleWalkthroughMarkStyle,
  useWalkthroughStore,
  type ShownWalkthrough,
} from "./walkthroughStore";

const NOT_LOADED: EditorUiRefusal = {
  variant: "EditorNotReady",
  message: "The editor has not loaded the project yet; retry in a moment.",
};

/// Clear of the subject's own outline and focus ring.
const MARK_PAD_PX = 4;

type Answer = { result: EditorUiReport | WalkthroughShown } | { refusal: EditorUiRefusal };

function answerAsk(ask: EditorUiAsk, ctx: AnchorContext, view: EditorUiReport["view"], language: string): Answer {
  if (ctx.summary === null) return { refusal: NOT_LOADED };
  if (ask.kind === "read") return { result: editorUiReport(ctx, view, language) };
  const resolved = resolveSteps(ask.steps.map((s) => s.anchor), ctx);
  if (!Array.isArray(resolved)) return { refusal: resolved };
  showWalkthrough(ask.client, ask.steps);
  return { result: { steps: resolved.map((r) => r.shown) } };
}

const CARD_ONLY: ResolvedAnchor = { element: null, shown: { shown_on: "card" }, closedPanel: null };

/// The step's anchor as it stands now, followed while the step shows: a panel
/// opens, a clip scrolls into the mounted window, a strip overflows.
function useResolvedAnchor(step: WalkthroughStep, ctx: AnchorContext): ResolvedAnchor {
  const resolve = (): ResolvedAnchor => {
    const r = resolveAnchor(step.anchor, "anchor", ctx);
    // An anchor that named something when the walkthrough was accepted and
    // names nothing now (a clip since deleted) leaves the card on its own.
    return "variant" in r ? CARD_ONLY : r;
  };
  const [resolved, setResolved] = useState(resolve);
  const latest = useRef(resolve);
  useLayoutEffect(() => {
    latest.current = resolve;
  });
  useEffect(() => {
    let frame = 0;
    const check = () => {
      frame = 0;
      const next = latest.current();
      setResolved((prev) => (
        prev.element === next.element && prev.closedPanel === next.closedPanel && prev.shown.shown_on === next.shown.shown_on ? prev : next
      ));
    };
    const schedule = () => {
      if (frame === 0) frame = requestAnimationFrame(check);
    };
    const seen = new MutationObserver(schedule);
    seen.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-panel-visible"] });
    return () => {
      seen.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);
  return resolved;
}

function WalkthroughMark({ subject }: { subject: Element }) {
  const markStyle = useWalkthroughStore((s) => s.markStyle);
  const markRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const mark = markRef.current;
    if (mark === null) return;
    const place = () => {
      const r = subject.getBoundingClientRect();
      mark.style.left = `${r.left - MARK_PAD_PX}px`;
      mark.style.top = `${r.top - MARK_PAD_PX}px`;
      mark.style.width = `${r.width + MARK_PAD_PX * 2}px`;
      mark.style.height = `${r.height + MARK_PAD_PX * 2}px`;
    };
    place();
    return followAnchor(subject, mark, place);
  }, [subject]);
  return createPortal(
    <div ref={markRef} className="walkthrough-mark" data-mark-style={markStyle} data-testid="walkthrough-mark" aria-hidden="true" />,
    document.body,
  );
}

interface StepProps {
  shown: ShownWalkthrough;
  ctx: AnchorContext;
  onOpenPanel: ((kind: PanelKind) => void) | undefined;
}

function WalkthroughStepView({ shown, ctx, onOpenPanel }: StepProps) {
  const { t } = useTranslation();
  const markStyle = useWalkthroughStore((s) => s.markStyle);
  const step = shown.steps[shown.index]!;
  const { element, shown: drawn, closedPanel } = useResolvedAnchor(step, ctx);
  const command = "command" in step.anchor ? step.anchor.command : null;

  // The user doing the step is what finishes it.
  useEffect(() => {
    if (command === null) return;
    return subscribeCommandRuns((id) => {
      if (id === command) nextWalkthroughStep();
    });
  }, [command]);

  const last = shown.index + 1 >= shown.steps.length;
  return (
    <>
      {element !== null && <WalkthroughMark subject={element} />}
      <AppFloat
        title={t("walkthrough.step", { step: shown.index + 1, steps: shown.steps.length })}
        anchor={element}
        placement="bottom-start"
        onClose={dismissWalkthrough}
        className="walkthrough-card"
        data-testid="walkthrough-card"
      >
        {drawn.label !== undefined && (
          <p className="walkthrough-subject">
            <span>{drawn.label}</span>
            {drawn.keys !== undefined && <kbd className="walkthrough-key">{drawn.keys}</kbd>}
          </p>
        )}
        <p className="walkthrough-text">{step.text}</p>
        {closedPanel !== null && onOpenPanel && (
          <Button variant="secondary" size="lg" onClick={() => onOpenPanel(closedPanel)}>
            {t("walkthrough.open_panel", { panel: t(`dock_workspace.panels.${closedPanel}`) })}
          </Button>
        )}
        <footer className="walkthrough-actions">
          <span className="walkthrough-from">{t("walkthrough.from", { client: shown.client })}</span>
          {/* TRIAL: goes with the mark style that is not chosen (`walkthroughStore`). */}
          <Button variant="ghost" size="lg" onClick={toggleWalkthroughMarkStyle} data-testid="walkthrough-mark-style">
            {t(markStyle === "dim" ? "walkthrough.mark_ring" : "walkthrough.mark_dim")}
          </Button>
          {shown.index > 0 && (
            <Button variant="secondary" size="lg" onClick={previousWalkthroughStep}>
              {t("walkthrough.back")}
            </Button>
          )}
          <Button variant="default" size="lg" onClick={nextWalkthroughStep} data-testid="walkthrough-next">
            {t(last ? "walkthrough.done" : "walkthrough.next")}
          </Button>
        </footer>
      </AppFloat>
    </>
  );
}

interface WalkthroughLayerProps {
  /// Which layout the window shows, for `project://ui`.
  view: EditorUiReport["view"];
  /// Opens a closed panel a step points at; absent where the layout has none.
  onOpenPanel?: ((kind: PanelKind) => void) | undefined;
}

/// Mounted once per layout, inside the bindings provider.
export function WalkthroughLayer({ view, onOpenPanel }: WalkthroughLayerProps) {
  const { t, i18n } = useTranslation();
  const bindings = useAllEffectiveBindings();
  const summary = useProjectStore((s) => s.summary);
  const current = useWalkthroughStore((s) => s.current);
  const ctx: AnchorContext = { t, bindings, summary };

  const asked = useRef({ ctx, view, language: i18n.language });
  useLayoutEffect(() => {
    asked.current = { ctx, view, language: i18n.language };
  });
  useEffect(() => {
    const unlisten = listen<EditorUiAskMessage>(EDITOR_UI_ASK_EVENT, ({ payload }) => {
      const now = asked.current;
      const message: EditorUiAnswerMessage = { request_id: payload.request_id, ...answerAsk(payload.ask, now.ctx, now.view, now.language) };
      // An answer is no edit: it skips the publication barrier `invoke` waits on.
      void invokeRaw(EDITOR_UI_ANSWER, message as unknown as Record<string, unknown>).catch(() => {});
    });
    return () => void unlisten.then((f) => f());
  }, []);

  if (current === null) return null;
  return <WalkthroughStepView key={`${current.serial}:${current.index}`} shown={current} ctx={ctx} onOpenPanel={onOpenPanel} />;
}
