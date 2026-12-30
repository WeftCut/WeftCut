// The editor's half of `project://ui` and `show_walkthrough`
// (`main/mcp/editorUi.ts`): it answers main's asks, and draws the walkthrough
// showing — a mark around what the step points at and a card beside it, or a
// pill in the corner while a collapsible one is folded. The mark takes no
// pointer events and the card is an `AppFloat` (ADR 0191), so the user works
// the app under both.
import { useEffect, useLayoutEffect, useRef, useState, type Ref } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { CheckIcon, ChevronRightIcon, MinusIcon, Signpost } from "lucide-react";
import { AppIcon } from "@/components/AppIcon";
import { AppTooltip } from "@/components/AppTooltip";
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
} from "../../shared/editorUi";
import type { PanelKind } from "../../shared/panelKinds";
import { listen } from "../bridge/events";
import { invokeRaw } from "../bridge/ipc";
import { AppFloat, followAnchor } from "../components/AppFloat";
import { useAllEffectiveBindings } from "../shortcuts/bindings-context";
import { subscribeCommandRuns } from "../shortcuts/useShortcuts";
import { useProjectStore } from "../state/projectStore";
import { CARD_ONLY, resolveAnchor, resolveSteps, type AnchorContext, type ResolvedAnchor } from "./anchors";
import { editorUiReport } from "./uiReport";
import {
  dismissWalkthrough,
  nextWalkthroughStep,
  previousWalkthroughStep,
  setWalkthroughCollapsed,
  showWalkthrough,
  useWalkthroughStore,
  type AppWalkthroughStep,
  type ShownWalkthrough,
} from "./walkthroughStore";

const NOT_LOADED: EditorUiRefusal = {
  variant: "EditorNotReady",
  message: "The editor has not loaded the project yet; retry in a moment.",
};

/// Clear of the subject's own outline and focus ring.
const MARK_PAD_PX = 4;
/// How long a step's button says it is done before its label comes back.
const ACTION_DONE_MS = 1500;

type Answer = { result: EditorUiReport | WalkthroughShown } | { refusal: EditorUiRefusal };

function answerAsk(ask: EditorUiAsk, ctx: AnchorContext, view: EditorUiReport["view"], language: string): Answer {
  if (ctx.summary === null) return { refusal: NOT_LOADED };
  if (ask.kind === "read") return { result: editorUiReport(ctx, view, language) };
  const resolved = resolveSteps(ask.steps.map((s) => s.anchor), ctx);
  if (!Array.isArray(resolved)) return { refusal: resolved };
  showWalkthrough(ask.client, ask.steps);
  return { result: { steps: resolved.map((r) => r.shown) } };
}

/// The step's anchor as it stands now, followed while the step shows: a panel
/// opens, a clip scrolls into the mounted window, a strip overflows.
function useResolvedAnchor(step: AppWalkthroughStep, ctx: AnchorContext): ResolvedAnchor {
  const resolve = (): ResolvedAnchor => {
    if (step.anchor === null) return CARD_ONLY;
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
    <div ref={markRef} className="walkthrough-mark" data-testid="walkthrough-mark" aria-hidden="true" />,
    document.body,
  );
}

interface StepProps {
  shown: ShownWalkthrough;
  ctx: AnchorContext;
  onOpenPanel: ((kind: PanelKind) => void) | undefined;
}

/// A folded walkthrough: where the user is, and whose it is. A click unfolds it.
function WalkthroughPill({ shown, pillRef }: { shown: ShownWalkthrough; pillRef: Ref<HTMLButtonElement> }) {
  const { t } = useTranslation();
  const at = { step: shown.index + 1, steps: shown.steps.length };
  return createPortal(
    <button
      ref={pillRef}
      type="button"
      className="walkthrough-pill"
      data-testid="walkthrough-pill"
      aria-label={t("walkthrough.expand", at)}
      onClick={() => setWalkthroughCollapsed(false)}
    >
      <AppIcon icon={Signpost} size="caption" aria-hidden />
      <span className="walkthrough-pill-count">{`${at.step}/${at.steps}`}</span>
      <span className="walkthrough-pill-from">{shown.client}</span>
    </button>,
    document.body,
  );
}

function WalkthroughDetail({ detail }: { detail: NonNullable<AppWalkthroughStep["detail"]> }) {
  return (
    <details className="walkthrough-detail">
      <summary className="walkthrough-detail-summary" data-float-no-drag>
        <AppIcon icon={ChevronRightIcon} size="body" className="walkthrough-detail-chevron" aria-hidden />
        {detail.summary}
      </summary>
      {/* Selectable: a press inside selects text instead of dragging the card. */}
      <pre className="walkthrough-detail-body" data-float-no-drag>{detail.body}</pre>
    </details>
  );
}

function WalkthroughAction({ action }: { action: NonNullable<AppWalkthroughStep["action"]> }) {
  // A count, not a flag: a second press while it says done starts the moment again.
  const [presses, setPresses] = useState(0);
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (presses === 0) return;
    const timer = setTimeout(() => setDone(false), ACTION_DONE_MS);
    return () => clearTimeout(timer);
  }, [presses]);
  const onClick = () => {
    action.run();
    if (action.doneLabel === undefined) return;
    setDone(true);
    setPresses((n) => n + 1);
  };
  const showDone = done && action.doneLabel !== undefined;
  return (
    <Button variant="secondary" size="lg" onClick={onClick} data-testid="walkthrough-action" data-done={showDone || undefined}>
      {/* Fades in on a swap only, never when the step first shows. */}
      <span key={showDone ? "done" : "label"} className={presses > 0 ? "walkthrough-action-swap" : undefined} aria-live="polite">
        {showDone ? action.doneLabel : action.label}
      </span>
    </Button>
  );
}

function WalkthroughStepView({ shown, ctx, onOpenPanel }: StepProps) {
  const { t } = useTranslation();
  const step = shown.steps[shown.index]!;
  const { element, shown: drawn, closedPanel } = useResolvedAnchor(step, ctx);
  const command = step.anchor !== null && "command" in step.anchor ? step.anchor.command : null;

  // The user doing the step is what finishes it.
  useEffect(() => {
    if (command === null) return;
    return subscribeCommandRuns((id) => {
      if (id === command) nextWalkthroughStep();
    });
  }, [command]);

  // Folding and unfolding hand the keyboard across: the control that undoes
  // the move takes the focus when nothing else holds it. A card leaving gives
  // the focus back where it came from first (`AppFloat`), and that wins.
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const collapseRef = useRef<HTMLButtonElement | null>(null);
  const wasCollapsed = useRef(shown.collapsed);
  useLayoutEffect(() => {
    if (wasCollapsed.current === shown.collapsed) return;
    wasCollapsed.current = shown.collapsed;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    (shown.collapsed ? pillRef : collapseRef).current?.focus({ preventScroll: true });
  }, [shown.collapsed]);

  if (shown.collapsed) return <WalkthroughPill shown={shown} pillRef={pillRef} />;

  const last = shown.index + 1 >= shown.steps.length;
  const collapse = shown.collapsible && (
    <AppTooltip label={t("walkthrough.collapse")}>
      <button
        ref={collapseRef}
        type="button"
        className="app-float-icon"
        onClick={() => setWalkthroughCollapsed(true)}
        aria-label={t("walkthrough.collapse")}
        data-testid="walkthrough-collapse"
      >
        <AppIcon icon={MinusIcon} size="body" aria-hidden />
      </button>
    </AppTooltip>
  );
  return (
    <>
      {element !== null && <WalkthroughMark subject={element} />}
      <AppFloat
        title={t("walkthrough.step", { step: shown.index + 1, steps: shown.steps.length })}
        anchor={element}
        placement="bottom-start"
        onClose={dismissWalkthrough}
        headerActions={collapse}
        className={shown.collapsible ? "walkthrough-card walkthrough-card-collapsible" : "walkthrough-card"}
        data-testid="walkthrough-card"
      >
        {drawn.label !== undefined && (
          <p className="walkthrough-subject">
            <span>{drawn.label}</span>
            {drawn.keys !== undefined && <kbd className="walkthrough-key">{drawn.keys}</kbd>}
          </p>
        )}
        <p className="walkthrough-text">{step.text}</p>
        {shown.settled && step.doneText !== undefined ? (
          <p className="walkthrough-settled" data-testid="walkthrough-settled" aria-live="polite">
            <AppIcon icon={CheckIcon} size="body" aria-hidden />
            <span>{step.doneText}</span>
          </p>
        ) : (
          <>
            {step.detail !== undefined && <WalkthroughDetail detail={step.detail} />}
            {step.action !== undefined && <WalkthroughAction action={step.action} />}
          </>
        )}
        {closedPanel !== null && onOpenPanel && (
          <Button variant="secondary" size="lg" onClick={() => onOpenPanel(closedPanel)}>
            {t("walkthrough.open_panel", { panel: t(`dock_workspace.panels.${closedPanel}`) })}
          </Button>
        )}
        <footer className="walkthrough-actions">
          <span className="walkthrough-from">{t("walkthrough.from", { client: shown.client })}</span>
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
