// PROTOTYPE (proto/review-compare-live): a second scene inside the preview's
// one Compositor. The review baseline's composition gets its own
// `CompositionNode`, sharing the Compositor's decoder pool, ingests and
// Application with the live node, so both sides draw in the same render pass
// the ticker already runs. Nothing here creates a second renderer, a Worker or
// a second canvas.
//
// The seam: the live node keeps the Compositor's `stage` container; this scene
// adds a sibling container for the baseline node and, while it exists, owns
// both containers' transforms and masks (side by side, or a wipe). Each side
// is a scaled, masked container drawn straight into the canvas, never a
// RenderTexture: a scale of 0.5 already rasterizes each side at half the
// canvas size, and an RT would only add a pass.
//
// Pool keys of the baseline node carry the `BASE_PATH` prefix, so a layer id
// the baseline shares with the live project (a split keeps one half's id)
// opens its own decode session at its own time instead of fighting the live
// one for a ring.
import { Container, Graphics, Text } from "pixi.js";
import type { Application } from "pixi.js";
import type { ProjectSummary } from "../ipc";
import { compositionOrRoot, EMPTY_COMPOSITION } from "../ipc/compositions";
import { snapFrameFloor } from "../frames";
import { CompositionNode, type ClipPerfRow, type CompositionNodeHost } from "./CompositionNode";
import { planPreviewDecodePriority, type PreviewDecodePriorityPlan } from "./decoder/previewDecodePriority";
import { swapKeys } from "./swapKeys";
import type { Compositor } from "./Compositor";

/** The preview's Compositor while one is mounted, for the compare
 *  controller to borrow (PixiPreview registers it). */
let previewCompositor: Compositor | null = null;
export function setComparePreviewCompositor(c: Compositor | null): void { previewCompositor = c; }
export function comparePreviewCompositor(): Compositor | null { return previewCompositor; }

export type CompareLayout = "side" | "wipe";
export type CompareSide = "before" | "after";

/** Root path of the baseline node: every pool key it opens starts with it. */
export const BASE_PATH = "review-base:";
const PREWARM_US = 1_000_000;

export interface CompareSceneInit {
  app: Application;
  liveStage: Container;
  host: CompositionNodeHost;
  width: number;
  height: number;
  summary: ProjectSummary;
  compositionId: string;
  layout: CompareLayout;
  /** The baseline side's clock, read once per composite. */
  timeUs: () => number;
  playing: () => boolean;
}

export interface CompareBadges {
  audible: CompareSide | null;
  waiting: CompareSide | null;
}

export class CompareScene {
  readonly node: CompositionNode;
  private readonly app: Application;
  private readonly liveStage: Container;
  private readonly baseStage = new Container();
  private readonly liveMask = new Graphics();
  private readonly baseMask = new Graphics();
  private readonly overlay = new Container();
  private readonly divider = new Graphics();
  private readonly labels: Record<CompareSide, Text>;
  private readonly width: number;
  private readonly height: number;
  private layoutMode: CompareLayout;
  /** Wipe split, 0..1 of the width: the baseline is left of it. */
  private split = 0.5;
  private badges: CompareBadges = { audible: null, waiting: null };
  private readonly timeUsOf: () => number;
  private readonly summary: ProjectSummary;
  readonly playing: () => boolean;
  /** Visible baseline clips painted stale this sweep, and in total. */
  lateThisSweep = 0;
  lateSweeps = 0;
  sweeps = 0;
  private lastPlan: { tUs: number; plan: PreviewDecodePriorityPlan; keys: string[] } | null = null;
  private disposed = false;

  constructor(init: CompareSceneInit) {
    this.app = init.app;
    this.liveStage = init.liveStage;
    this.width = init.width;
    this.height = init.height;
    this.layoutMode = init.layout;
    this.timeUsOf = init.timeUs;
    this.playing = init.playing;
    this.summary = init.summary;
    const composition = compositionOrRoot(init.summary, init.compositionId) ?? EMPTY_COMPOSITION;
    this.node = new CompositionNode({
      // Late and held frames are this side's own count; the live side's sync
      // and underrun tracking never hear the baseline.
      host: { ...init.host, noteLateLayer: () => { this.lateThisSweep += 1; },
        noteFrameTiming: () => {}, noteHeldScene: () => {}, noteImportFrame: () => {}, noteUnsupported: () => {} },
      composition,
      summary: init.summary,
      width: composition.width,
      height: composition.height,
      path: BASE_PATH,
      depth: 0,
      offsetUs: 0,
      windowStartUs: Number.NEGATIVE_INFINITY,
      windowEndUs: Number.POSITIVE_INFINITY,
    });
    this.baseStage.addChild(this.node.container);
    // Masks live beside what they clip: the node clears its own container
    // on every composite (`compositeVisual`), so nothing extra may sit in it.
    const stage = this.app.stage;
    const liveIndex = stage.getChildIndex(this.liveStage);
    stage.addChildAt(this.baseStage, liveIndex);
    stage.addChild(this.liveMask, this.baseMask, this.overlay);
    this.liveStage.mask = this.liveMask;
    this.baseStage.mask = this.baseMask;
    const style = { fill: 0xffffff, fontSize: Math.round(this.height / 30), fontFamily: "sans-serif", fontWeight: "600" as const };
    this.labels = { before: new Text({ text: "Before", style }), after: new Text({ text: "After", style }) };
    for (const t of Object.values(this.labels)) { t.alpha = 0.9; this.overlay.addChild(t); }
    this.overlay.addChild(this.divider);
    this.applyLayout();
  }

  get layout(): CompareLayout { return this.layoutMode; }

  setLayout(layout: CompareLayout): void {
    if (layout === this.layoutMode) return;
    this.layoutMode = layout;
    this.applyLayout();
  }

  setSplit(split: number): void {
    this.split = Math.min(1, Math.max(0, split));
    if (this.layoutMode === "wipe") this.applyLayout();
  }

  setBadges(badges: CompareBadges): void {
    if (badges.audible === this.badges.audible && badges.waiting === this.badges.waiting) return;
    this.badges = badges;
    this.drawLabels();
  }

  /** Composite the baseline at its own clock: one sweep of its node. */
  composite(fpsNum: number, fpsDen: number, previewEffectsEnabled: boolean): void {
    if (this.disposed) return;
    const tUs = snapFrameFloor(this.timeUsOf(), fpsNum, fpsDen);
    this.lateThisSweep = 0;
    this.node.compositeVisual(tUs, { previewEffectsEnabled });
    this.sweeps += 1;
    if (this.lateThisSweep > 0 && this.playing()) this.lateSweeps += 1;
  }

  /** The baseline's demand plan at its clock, as pool keys to protect.
   *  Declared before `prepare` opens anything, as the live plan is. */
  planKeys(fpsNum: number, fpsDen: number): string[] {
    return this.plan(fpsNum, fpsDen).keys;
  }

  /** Open and target what the baseline plays now and next. */
  prepare(fpsNum: number, fpsDen: number): void {
    const { plan } = this.plan(fpsNum, fpsDen);
    for (const target of [...plan.activeTargets, ...plan.upcomingTargets]) {
      const source = this.node.prewarmClip(target.layer, target.path);
      if (source) void source.requestFrameAt(target.sourceUs);
    }
  }

  private plan(fpsNum: number, fpsDen: number): { plan: PreviewDecodePriorityPlan; keys: string[] } {
    const tUs = snapFrameFloor(this.timeUsOf(), fpsNum, fpsDen);
    if (this.lastPlan?.tUs === tUs) return this.lastPlan;
    const plan = planPreviewDecodePriority(this.node.composition, tUs, PREWARM_US, this.summary);
    const keys: string[] = [];
    for (const { layer, key } of [...plan.activeTargets, ...plan.upcomingTargets]) {
      if (layer.params.kind !== "VideoClip") continue;
      const own = BASE_PATH + key;
      keys.push(own, swapKeys(own, layer.params.media_id).swapLayerId);
    }
    this.lastPlan = { tUs, plan, keys };
    return this.lastPlan;
  }

  clipPerfRows(out: ClipPerfRow[]): void { this.node.clipPerfRows(out); }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.node.dispose();
    this.liveStage.mask = null;
    this.liveStage.scale.set(1);
    this.liveStage.position.set(0, 0);
    for (const c of [this.baseStage, this.liveMask, this.baseMask, this.overlay]) {
      c.parent?.removeChild(c);
      c.destroy({ children: true });
    }
  }

  private applyLayout(): void {
    const { width: w, height: h } = this;
    this.liveMask.clear();
    this.baseMask.clear();
    this.divider.clear();
    if (this.layoutMode === "side") {
      // Each side at half size, letterboxed into its half of the canvas.
      this.baseStage.scale.set(0.5);
      this.baseStage.position.set(0, h / 4);
      this.liveStage.scale.set(0.5);
      this.liveStage.position.set(w / 2, h / 4);
      this.baseMask.rect(0, h / 4, w / 2, h / 2).fill(0xffffff);
      this.liveMask.rect(w / 2, h / 4, w / 2, h / 2).fill(0xffffff);
      this.divider.rect(w / 2 - 1, h / 4, 2, h / 2).fill({ color: 0x000000 });
    } else {
      const x = Math.round(w * this.split);
      this.baseStage.scale.set(1);
      this.baseStage.position.set(0, 0);
      this.liveStage.scale.set(1);
      this.liveStage.position.set(0, 0);
      this.baseMask.rect(0, 0, Math.max(1, x), h).fill(0xffffff);
      this.liveMask.rect(x, 0, Math.max(1, w - x), h).fill(0xffffff);
      const lw = Math.max(2, Math.round(w / 640));
      this.divider.rect(x - lw / 2, 0, lw, h).fill({ color: 0xffffff, alpha: 0.9 });
    }
    this.drawLabels();
  }

  private drawLabels(): void {
    const { width: w, height: h } = this;
    const pad = Math.round(h / 60);
    const top = this.layoutMode === "side" ? h / 4 + pad : pad;
    const text = (side: CompareSide): string => {
      const name = side === "before" ? "Before" : "After";
      const parts = [name];
      if (this.badges.audible === side) parts.push("♪");
      if (this.badges.waiting === side) parts.push("waiting");
      return parts.join("  ");
    };
    this.labels.before.text = text("before");
    this.labels.after.text = text("after");
    this.labels.before.position.set(pad, top);
    const afterLeft = this.layoutMode === "side" ? w / 2 + pad : w - pad - this.labels.after.width;
    this.labels.after.position.set(afterLeft, top);
  }
}
