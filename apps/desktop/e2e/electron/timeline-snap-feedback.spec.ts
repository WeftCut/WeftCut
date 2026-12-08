import { expect, test } from "@playwright/test";
import { fileURLToPath } from "node:url";
import {
  invokeCmd,
  launchApp,
  newProject,
  rootSummary,
  tmpDir,
  waitForHook,
} from "./helpers/driver";

const canvas = { width: 640, height: 360, fpsNum: 30, fpsDen: 1 };
const MOD = process.platform === "darwin" ? "Meta" : "Control";

test("the timeline magnet is a plain one-click snap toggle; strength stays in Settings", async () => {
  const { app, page } = await launchApp();
  try {
    await newProject(page, { parentFolder: tmpDir("weftcut-timeline-magnet-"), name: "magnet", canvas });
    await expect(page.locator(".splash-screen")).toHaveCount(0, { timeout: 15_000 });
    type SnapSettings = { tail_snap_enabled: boolean; tail_snap_strength_px: number };
    const snapSettings = () => invokeCmd<SnapSettings>(page, "app_settings_get");
    const magnet = page.locator('button[data-quick-action="toggleTailSnap"]');
    await expect(magnet).toBeVisible();
    await expect(magnet).toHaveAttribute("aria-pressed", "true");
    const initial = await snapSettings();
    expect(initial.tail_snap_enabled).toBe(true);
    expect(initial.tail_snap_strength_px).toBeGreaterThan(0);
    // Each click flips the stored toggle with the button, and writes nothing
    // else: the strength is Settings' to change, never the magnet's.
    for (const enabled of [false, true]) {
      await magnet.click();
      await expect(magnet).toHaveAttribute("aria-pressed", String(enabled));
      await expect.poll(async () => {
        const s = await snapSettings();
        return { enabled: s.tail_snap_enabled, strength: s.tail_snap_strength_px };
      }).toEqual({ enabled, strength: initial.tail_snap_strength_px });
    }
  } finally {
    await app.close();
  }
});

for (const direction of ["right", "left"] as const) {
  test(`a clip drag to the ${direction} shows its target and can suspend snapping with Mod`, async () => {
    const { app, page } = await launchApp();
    try {
      await newProject(page, { parentFolder: tmpDir("weftcut-timeline-snap-guide-"), name: "guide", canvas });
      await expect(page.locator(".splash-screen")).toHaveCount(0, { timeout: 15_000 });
      await invokeCmd(page, "app_settings_set", { patch: { tail_snap_enabled: true, tail_snap_strength_px: 30 } });
      const right = direction === "right";
      const boundaryUs = right ? 3_000_000 : 4_000_000;
      // Ordinary color clips have no proxy jobs; the drag can be inspected while live.
      const target = await invokeCmd<string>(page, "add_color_layer", {
        tStartUs: 3_000_000, durationUs: 1_000_000,
      });
      const moving = await invokeCmd<string>(page, "add_color_layer", {
        tStartUs: right ? 0 : 5_000_000, durationUs: 1_000_000,
      });
      const display = page.locator('button[data-quick-action="toggleDisplayMode"]');
      if (await display.getAttribute("aria-pressed") === "true") await display.click();
      const sourceClip = page.locator(`.timeline-layer[data-layer-id="${moving}"]`);
      const targetClip = page.locator(`.timeline-layer[data-layer-id="${target}"]`);
      await expect(sourceClip).toBeVisible();
      await expect(targetClip).toBeVisible();
      const source = await sourceClip.boundingBox();
      const dest = await targetClip.boundingBox();
      if (!source || !dest) throw new Error("timeline clips missing bounds");
      const fromX = source.x + source.width / 2;
      const fromY = source.y + source.height / 2;
      // Approach the facing edge from the gap between the clips.
      const toX = right
        ? fromX + dest.x - (source.x + source.width) - 5
        : fromX + dest.x + dest.width - source.x + 5;
      const guide = page.getByTestId("timeline-snap-guide");
      await page.mouse.move(fromX, fromY);
      await page.mouse.down();
      await page.mouse.move(toX, fromY, { steps: 5 });
      await expect(guide).toHaveAttribute("data-snap-boundary-us", String(boundaryUs));

      await page.keyboard.down(MOD);
      await page.mouse.move(toX + 1, fromY);
      await expect(guide).toHaveCount(0);
      await page.keyboard.up(MOD);
      await page.mouse.move(toX, fromY);
      await expect(guide).toHaveAttribute("data-snap-boundary-us", String(boundaryUs));
      await page.mouse.up();
      await expect(guide).toHaveCount(0);

      await expect.poll(async () => {
        const s = await rootSummary<{ tracks: Array<{ layers: Array<{ id: string; t_start_us: number }> }> }>(page);
        return s.tracks.flatMap((t) => t.layers).find((layer) => layer.id === moving)?.t_start_us ?? null;
      }).toBe(right ? 2_000_000 : 4_000_000);
    } finally {
      await app.close();
    }
  });
}

test("the blade mark carries its snap, sits on the time it cuts at and is solid over the cut clip only", async () => {
  const { app, page } = await launchApp();
  try {
    await newProject(page, { parentFolder: tmpDir("weftcut-timeline-blade-guide-"), name: "blade-guide", canvas });
    await expect(page.locator(".splash-screen")).toHaveCount(0, { timeout: 15_000 });
    await invokeCmd(page, "app_settings_set", { patch: { tail_snap_enabled: true, tail_snap_strength_px: 30 } });
    const longId = await invokeCmd<string>(page, "add_color_layer", {
      tStartUs: 0, durationUs: 5_000_000,
    });
    const boundaryId = await invokeCmd<string>(page, "add_color_layer", {
      tStartUs: 3_000_000, durationUs: 1_000_000,
    });
    const display = page.locator('button[data-quick-action="toggleDisplayMode"]');
    if (await display.getAttribute("aria-pressed") === "true") await display.click();
    const long = page.locator(`.timeline-layer[data-layer-id="${longId}"]`);
    const boundary = page.locator(`.timeline-layer[data-layer-id="${boundaryId}"]`);
    await expect(long).toBeVisible();
    await expect(boundary).toBeVisible();
    const blade = page.locator('button[data-quick-action="toggleBladeMode"]');
    await blade.click();
    await expect(blade).toHaveAttribute("aria-checked", "true");
    const lb = await long.boundingBox();
    const bb = await boundary.boundingBox();
    if (!lb || !bb) throw new Error("missing blade fixture geometry");
    const mark = page.getByTestId("timeline-blade-mark");
    const hoverY = lb.y + lb.height / 2;
    const hoverX = bb.x - 5;
    await long.hover({ position: { x: hoverX - lb.x, y: lb.height / 2 } });
    await expect(mark).toHaveAttribute("data-snapped", "true");
    await expect(mark).toHaveAttribute("data-at-us", "3000000");
    // Blade mode draws no separate guide: the mark itself shows the snap.
    await expect(page.getByTestId("timeline-snap-guide")).toHaveCount(0);
    // One Time mark geometry: the cut's left edge is where the target clip
    // begins, and the line starts at the ruler's bottom edge.
    const snappedBox = await mark.boundingBox();
    const ruler = await page.getByTestId("timeline-ruler").boundingBox();
    if (!snappedBox || !ruler) throw new Error("missing blade mark geometry");
    expect(Math.abs(snappedBox.x - bb.x)).toBeLessThan(0.01);
    expect(Math.abs(snappedBox.y - (ruler.y + ruler.height))).toBeLessThan(0.01);
    const cut = page.getByTestId("timeline-blade-cut");
    await expect(cut).toHaveCount(1);
    await expect(cut).toHaveAttribute("data-layer-id", longId);

    await page.keyboard.down(MOD);
    await page.mouse.move(hoverX + 1, hoverY);
    await expect(mark).toHaveAttribute("data-snapped", "false");
    await page.keyboard.up(MOD);
    await page.mouse.move(hoverX, hoverY);
    await expect(mark).toHaveAttribute("data-snapped", "true");

    // A cut snapped to the playhead covers the playhead's pixels.
    // The seek reaches the playhead through the transport's emit, so wait for
    // the store and then for the drawn playhead to leave frame 0 before aiming
    // at it. `transportSeekUs` no-ops until the preview bridge registers, hence
    // the seek inside the poll.
    const playheadLine = page.getByTestId("timeline-playhead");
    const xBeforeSeek = (await playheadLine.boundingBox())?.x ?? null;
    await waitForHook(page, "transportSeekUs");
    await waitForHook(page, "getPlayheadUs");
    await expect.poll(async () => {
      await page.evaluate(() => (window as any).__weftcutTest.transportSeekUs(1_500_000));
      return page.evaluate(() => (window as any).__weftcutTest.getPlayheadUs() as number);
    }).toBe(1_500_000);
    await expect.poll(async () => (await playheadLine.boundingBox())?.x ?? null).not.toBe(xBeforeSeek);
    const playhead = await playheadLine.boundingBox();
    if (!playhead) throw new Error("missing playhead geometry");
    await page.mouse.move(playhead.x + 4, hoverY);
    await expect(mark).toHaveAttribute("data-at-us", "1500000");
    const atPlayhead = await mark.boundingBox();
    if (!atPlayhead) throw new Error("missing blade mark geometry");
    expect(Math.abs(atPlayhead.x - playhead.x)).toBeLessThan(0.01);
    expect(atPlayhead.width).toBe(playhead.width);

    await page.mouse.move(lb.x + lb.width + 30, hoverY);
    await expect(mark).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("marker drag shares the same feedback and Mod suspension as clip drags", async () => {
  const { app, page } = await launchApp();
  try {
    await newProject(page, { parentFolder: tmpDir("weftcut-timeline-marker-guide-"), name: "marker-guide", canvas });
    await expect(page.locator(".splash-screen")).toHaveCount(0, { timeout: 15_000 });
    await invokeCmd(page, "app_settings_set", { patch: { tail_snap_enabled: true, tail_snap_strength_px: 30 } });
    const boundaryId = await invokeCmd<string>(page, "add_color_layer", {
      tStartUs: 3_000_000, durationUs: 1_000_000,
    });
    const markerId = await invokeCmd<string>(page, "add_marker", { tUs: 2_000_000, label: "Test marker" });
    const display = page.locator('button[data-quick-action="toggleDisplayMode"]');
    if (await display.getAttribute("aria-pressed") === "true") await display.click();
    const marker = page.locator(`[data-testid="timeline-marker"][data-marker-id="${markerId}"]`);
    const clip = page.locator(`.timeline-layer[data-layer-id="${boundaryId}"]`);
    await expect(marker).toBeVisible();
    await expect(clip).toBeVisible();
    const mb = await marker.boundingBox();
    const cb = await clip.boundingBox();
    if (!mb || !cb) throw new Error("missing marker or target geometry");
    const x = mb.x + Math.min(mb.width / 2, 2), y = mb.y + mb.height / 2;
    const toX = x + cb.width * 0.95;
    const guide = page.getByTestId("timeline-snap-guide");
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(toX, y, { steps: 5 });
    await expect(guide).toHaveAttribute("data-snap-boundary-us", "3000000");
    // The guide reaches the marker it aligns, not only the clip lanes.
    const guideBox = await guide.boundingBox();
    if (!guideBox) throw new Error("missing guide geometry");
    expect(guideBox.y).toBeLessThanOrEqual(mb.y);
    expect(guideBox.y + guideBox.height).toBeGreaterThanOrEqual(cb.y + cb.height);
    await page.keyboard.down(MOD);
    await page.mouse.move(toX + 1, y);
    await expect(guide).toHaveCount(0);
    await page.keyboard.up(MOD);
    await page.mouse.move(toX, y);
    await expect(guide).toHaveAttribute("data-snap-boundary-us", "3000000");
    await page.mouse.up();
    await expect(guide).toHaveCount(0);
    await expect.poll(async () => {
      const s = await rootSummary<{ markers: Array<{ id: string; t_us: number }> }>(page);
      return s.markers.find((marker) => marker.id === markerId)?.t_us ?? null;
    }).toBe(3_000_000);
  } finally {
    await app.close();
  }
});

// Modifier must be held BEFORE pointerdown: Ctrl+press on macOS opens the OS
// context menu, so a mid-drag-only test misses the regression from #156.
test("a clip drag with Mod held before press bypasses magnetic snap without opening a menu", async () => {
  const { app, page } = await launchApp();
  try {
    await newProject(page, { parentFolder: tmpDir("weftcut-timeline-prepress-drag-"), name: "prepress-drag", canvas });
    await expect(page.locator(".splash-screen")).toHaveCount(0, { timeout: 15_000 });
    await invokeCmd(page, "app_settings_set", { patch: { tail_snap_enabled: true, tail_snap_strength_px: 30 } });
    const targetId = await invokeCmd<string>(page, "add_color_layer", {
      tStartUs: 3_000_000, durationUs: 1_000_000,
    });
    const movingId = await invokeCmd<string>(page, "add_color_layer", {
      tStartUs: 0, durationUs: 1_000_000,
    });
    const display = page.locator('button[data-quick-action="toggleDisplayMode"]');
    if (await display.getAttribute("aria-pressed") === "true") await display.click();
    const moving = page.locator(`.timeline-layer[data-layer-id="${movingId}"]`);
    const target = page.locator(`.timeline-layer[data-layer-id="${targetId}"]`);
    await expect(moving).toBeVisible();
    await expect(target).toBeVisible();
    const source = await moving.boundingBox();
    const dest = await target.boundingBox();
    if (!source || !dest) throw new Error("missing prepress clip geometry");
    const x = source.x + source.width / 2;
    const y = source.y + source.height / 2;
    const toX = x + dest.x - (source.x + source.width) - 5;
    const guide = page.getByTestId("timeline-snap-guide");
    type DragSummary = { history: { len: number }; tracks: Array<{ layers: Array<{ id: string; t_start_us: number }> }> };
    const movingStart = async () =>
      (await rootSummary<DragSummary>(page)).tracks.flatMap((t) => t.layers).find((layer) => layer.id === movingId)?.t_start_us;
    const historyBefore = (await rootSummary<DragSummary>(page)).history.len;
    await page.mouse.move(x, y);
    await page.keyboard.down(MOD);
    try {
      await page.mouse.down();
      await page.mouse.move(toX, y, { steps: 5 });
      await expect(guide).toHaveCount(0);
      await expect(page.getByRole("menu")).toHaveCount(0);
      await page.mouse.up();
    } finally {
      await page.keyboard.up(MOD);
    }
    // The committed move is the witness that the drag ran and was released;
    // the negatives below are read after it.
    await expect.poll(movingStart).not.toBe(0);
    expect(await movingStart(), "the move landed where the pointer left it, not on the magnet's target").not.toBe(2_000_000);
    expect((await rootSummary<DragSummary>(page)).history.len).toBe(historyBefore + 1);
    await expect(guide).toHaveCount(0);
    await expect(page.getByRole("menu")).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("a blade click with Mod held before press cuts on the frame grid and opens no context menu", async () => {
  const { app, page } = await launchApp();
  try {
    await newProject(page, { parentFolder: tmpDir("weftcut-timeline-prepress-blade-"), name: "prepress-blade", canvas });
    await expect(page.locator(".splash-screen")).toHaveCount(0, { timeout: 15_000 });
    await invokeCmd(page, "app_settings_set", { patch: { tail_snap_enabled: true, tail_snap_strength_px: 30 } });
    const longId = await invokeCmd<string>(page, "add_color_layer", {
      tStartUs: 0, durationUs: 5_000_000,
    });
    const boundaryId = await invokeCmd<string>(page, "add_color_layer", {
      tStartUs: 3_000_000, durationUs: 1_000_000,
    });
    const display = page.locator('button[data-quick-action="toggleDisplayMode"]');
    if (await display.getAttribute("aria-pressed") === "true") await display.click();
    const long = page.locator(`.timeline-layer[data-layer-id="${longId}"]`);
    const boundary = page.locator(`.timeline-layer[data-layer-id="${boundaryId}"]`);
    await expect(long).toBeVisible();
    await expect(boundary).toBeVisible();
    const lb = await long.boundingBox();
    const bb = await boundary.boundingBox();
    if (!lb || !bb) throw new Error("missing prepress blade geometry");
    await page.locator('button[data-quick-action="toggleBladeMode"]').click();
    const x = bb.x - 5;
    const y = lb.y + lb.height / 2;
    const mark = page.getByTestId("timeline-blade-mark");
    await page.mouse.move(x, y);
    await expect(mark).toHaveAttribute("data-snapped", "true");
    await page.mouse.move(x - 40, y);
    await page.keyboard.down(MOD);
    try {
      await page.mouse.move(x, y);
      await expect(mark).toHaveAttribute("data-snapped", "false");
      await page.mouse.down();
      await page.mouse.up();
      await expect(page.getByRole("menu")).toHaveCount(0);
    } finally {
      await page.keyboard.up(MOD);
    }
    await expect.poll(async () => {
      const s = await rootSummary<{ tracks: Array<{ layers: Array<{ id: string; t_start_us: number; t_end_us: number }> }> }>(page);
      return s.tracks.flatMap((t) => t.layers).length;
    }).toBeGreaterThan(2);
    const summary = await rootSummary<{ tracks: Array<{ layers: Array<{ id: string; t_start_us: number; t_end_us: number }> }> }>(page);
    const layers = summary.tracks.flatMap((t) => t.layers);
    // The cut's right half is the one new layer; it starts where the blade cut.
    const pieces = layers.filter((layer) => layer.id !== longId && layer.id !== boundaryId);
    expect(pieces).toHaveLength(1);
    const cutUs = pieces[0]!.t_start_us;
    expect(layers.find((layer) => layer.id === longId)?.t_end_us).toBe(cutUs);
    // Short of the boundary the magnet would have pulled it to, near the pointer.
    expect(cutUs).toBeGreaterThan(2_500_000);
    expect(cutUs).toBeLessThan(3_000_000);
    // On the canvas's frame grid: the bypass drops the magnet, not the grid.
    const frame = (cutUs * canvas.fpsNum) / (canvas.fpsDen * 1_000_000);
    expect(cutUs).toBe(Math.round((Math.round(frame) * canvas.fpsDen * 1_000_000) / canvas.fpsNum));
    await expect(page.getByRole("menu")).toHaveCount(0);
  } finally {
    await app.close();
  }
});

// This is intentional beyond #156's visual contract: a browser cancellation
// must abandon the gesture and clear its guide, never commit an abandoned drag.
for (const cancelWith of ["pointercancel", "Escape", "blade tool"] as const) {
  test(`${cancelWith} abandons an in-progress clip drag and clears the magnetic guide`, async () => {
    const { app, page } = await launchApp();
    try {
      await newProject(page, {
        parentFolder: tmpDir("weftcut-timeline-snap-pointercancel-"),
        name: "snap-pointercancel",
        canvas,
      });
      await expect(page.locator(".splash-screen")).toHaveCount(0, { timeout: 15_000 });
      await invokeCmd(page, "app_settings_set", { patch: { tail_snap_enabled: true, tail_snap_strength_px: 30 } });
      const targetId = await invokeCmd<string>(page, "add_color_layer", {
        tStartUs: 3_000_000, durationUs: 1_000_000,
      });
      const movingId = await invokeCmd<string>(page, "add_color_layer", {
        tStartUs: 0, durationUs: 1_000_000,
      });
      const display = page.locator('button[data-quick-action="toggleDisplayMode"]');
      if (await display.getAttribute("aria-pressed") === "true") await display.click();
      const sourceClip = page.locator(`.timeline-layer[data-layer-id="${movingId}"]`);
      const targetClip = page.locator(`.timeline-layer[data-layer-id="${targetId}"]`);
      await expect(sourceClip).toBeVisible();
      await expect(targetClip).toBeVisible();
      const source = await sourceClip.boundingBox();
      const target = await targetClip.boundingBox();
      if (!source || !target) throw new Error("timeline clips missing bounds");
      const fromX = source.x + source.width / 2;
      const fromY = source.y + source.height / 2;
      const toX = fromX + target.x - (source.x + source.width) - 5;
      const guide = page.getByTestId("timeline-snap-guide");
      type CancelSummary = {
        history: { len: number };
        markers: unknown[];
        tracks: Array<{ layers: Array<{ id: string; t_start_us: number }> }>;
      };
      const before = await rootSummary<CancelSummary>(page);
      await page.mouse.move(fromX, fromY);
      await page.mouse.down();
      await page.mouse.move(toX, fromY, { steps: 5 });
      await expect(guide).toHaveAttribute("data-snap-boundary-us", "3000000");
      switch (cancelWith) {
        case "pointercancel":
          // Chromium's mouse is pointer 1, and the drag belongs to the pointer
          // that pressed: a cancel naming any other one is not this drag's.
          await page.evaluate(() => window.dispatchEvent(
            new PointerEvent("pointercancel", { bubbles: true, pointerType: "mouse", pointerId: 1 }),
          ));
          break;
        case "Escape":
          await page.keyboard.press("Escape");
          break;
        case "blade tool":
          await page.keyboard.press("c");
          await expect(page.locator('button[data-quick-action="toggleBladeMode"]')).toHaveAttribute("aria-checked", "true");
          break;
      }
      await expect(guide).toHaveCount(0);
      await page.mouse.up();
      // A later command is the witness that the release was processed: anything
      // the release committed lands in history before the marker does.
      await invokeCmd(page, "add_marker", { tUs: 0 });
      await expect.poll(async () => (await rootSummary<CancelSummary>(page)).markers.length)
        .toBe(before.markers.length + 1);
      const after = await rootSummary<CancelSummary>(page);
      expect(after.history.len, "the abandoned drag committed nothing").toBe(before.history.len + 1);
      const layersAfter = after.tracks.flatMap((track) => track.layers);
      expect(layersAfter.find((layer) => layer.id === movingId)?.t_start_us).toBe(0);
      expect(layersAfter, "the release cut nothing").toHaveLength(before.tracks.flatMap((track) => track.layers).length);
    } finally {
      await app.close();
    }
  });
}

for (const { fpsNum, fpsDen } of [canvas, { fpsNum: 30_000, fpsDen: 1001 }]) {
  const alignments = fpsDen === 1 ? ["aligned", "adjacent-frame"] : ["aligned", "adjacent-frame", "audio"];
  for (const alignment of alignments) {
    const aligned = alignment !== "adjacent-frame";
    test(`reversing a track-only drag at ${fpsNum}/${fpsDen} fps (${alignment} edge)`, async () => {
      const { app, page } = await launchApp();
      try {
        await newProject(page, {
          parentFolder: tmpDir("weftcut-timeline-vertical-guide-"),
          name: "vertical-guide",
          canvas: { ...canvas, fpsNum, fpsDen },
        });
        await expect(page.locator(".splash-screen")).toHaveCount(0, { timeout: 15_000 });
        await invokeCmd(page, "app_settings_set", {
          patch: { tail_snap_enabled: true, tail_snap_strength_px: 30 },
        });
        const targetTrackId = await invokeCmd<string>(page, "add_track", {});
        const movingTrackId = await invokeCmd<string>(page, "add_track", {});
        // Keep the source lane available after the first move empties it.
        await invokeCmd(page, "add_color_layer", {
          trackId: movingTrackId, tStartUs: 4_000_000, durationUs: 1_000_000,
        });
        const frameUs = (index: number) => Math.round(index * 1_000_000 * fpsDen / fpsNum);
        const boundaryUs = frameUs(aligned ? 61 : 62);
        const targetId = alignment === "audio"
          ? await invokeCmd<string>(page, "add_media_layer", {
              trackId: targetTrackId, tStartUs: boundaryUs,
              mediaId: await invokeCmd<string>(page, "import_media", {
                path: fileURLToPath(new URL("../fixtures/media/test_tones_10s.wav", import.meta.url)),
              }),
            })
          : await invokeCmd<string>(page, "add_color_layer", {
              trackId: targetTrackId, tStartUs: boundaryUs, durationUs: 1_000_000,
            });
        if (alignment === "audio") {
          // An audio edge sits on the frame grid like every edge (ADR 0038), so
          // at a fractional rate it lands exactly on the boundary it was placed at.
          const summary = await rootSummary<{
            tracks: Array<{ layers: Array<{ id: string; t_start_us: number }> }>;
          }>(page);
          const audio = summary.tracks.flatMap((track) => track.layers).find((layer) => layer.id === targetId);
          expect(audio?.t_start_us).toBe(boundaryUs);
        }
        const startUs = frameUs(15);
        const endUs = frameUs(61);
        const movingId = await invokeCmd<string>(page, "add_color_layer", {
          trackId: movingTrackId, tStartUs: startUs, durationUs: endUs - startUs,
        });
        const display = page.locator('button[data-quick-action="toggleDisplayMode"]');
        if (await display.getAttribute("aria-pressed") === "true") await display.click();
        const moving = page.locator(`.timeline-layer[data-layer-id="${movingId}"]`);
        const target = page.locator(`.timeline-layer[data-layer-id="${targetId}"]`);
        await expect(moving).toBeVisible();
        await expect(target).toBeVisible();
        const box = await moving.boundingBox();
        if (!box) throw new Error("missing moving clip geometry");
        const x = box.x + box.width / 2;
        const lane = (id: string) => page.locator(`[data-testid="track-lane"][data-track-id="${id}"]`);
        const centerY = async (id: string) => {
          const rect = await lane(id).boundingBox();
          if (!rect) throw new Error("missing destination lane");
          return rect.y + rect.height / 2;
        };
        const guide = page.getByTestId("timeline-snap-guide");
        const assertFeedback = async () => {
          if (aligned) await expect(guide).toHaveAttribute("data-snap-boundary-us", String(boundaryUs));
          else await expect(guide).toHaveCount(0);
        };
        for (const [from, to] of [[movingTrackId, targetTrackId], [targetTrackId, movingTrackId]]) {
          const fromY = await centerY(from);
          const toY = await centerY(to);
          await moving.click({ position: { x: box.width / 2, y: box.height / 2 } });
          await page.mouse.move(x, fromY);
          await page.mouse.down();
          await page.mouse.move(x, toY, { steps: 6 });
          await expect(lane(to).locator(moving)).toBeVisible();
          await assertFeedback();
          // Back over its own lane the clip is home with its time unchanged: its
          // edges sit on the same target as over the other lane, or on none.
          await page.mouse.move(x, fromY, { steps: 6 });
          await assertFeedback();
          await page.mouse.move(x, toY, { steps: 6 });
          await assertFeedback();
          await page.mouse.up();
          await expect(guide).toHaveCount(0);

          await expect.poll(async () => {
            const summary = await rootSummary<{
              tracks: Array<{ id: string; layers: Array<{ id: string; t_start_us: number; t_end_us: number }> }>;
            }>(page);
            const track = summary.tracks.find((item) => item.layers.some((layer) => layer.id === movingId));
            const layer = track?.layers.find((item) => item.id === movingId);
            return { trackId: track?.id, start: layer?.t_start_us, end: layer?.t_end_us };
          }).toEqual({ trackId: to, start: startUs, end: endUs });
        }
      } finally {
        await app.close();
      }
    });
  }
}
