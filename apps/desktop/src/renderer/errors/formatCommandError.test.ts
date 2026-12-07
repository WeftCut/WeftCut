// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { formatCommandError } from "./formatCommandError";
import i18n from "../i18n";
import { useProjectStore } from "../state/projectStore";
import type { CommandError } from "../../shared/commandErrors";
import type { CompositionSummary, ProjectSummary } from "../ipc";
import { summaryFixture } from "../testing/summaryFixture";
import { setProjectMotifs } from "../render/motifs/catalog";

/// Minimal mirror snapshot: two named clips on a labelled track, one track
/// with no label (positional fallback), 30 fps composition.
function seedStore(): void {
  const layer = (id: string, label: string | null, mediaLabel?: string) => ({
    id,
    label,
    t_start_us: 0,
    t_end_us: 2_000_000,
    kind: "Video",
    color_hint: "",
    enabled: true,
    locked: false,
    params: mediaLabel
      ? { kind: "VideoClip", media_id: "m-1", media_label: mediaLabel }
      : { kind: "Color" },
    effects: [],
  });
  const summary = summaryFixture({
    project_id: "p-1",
    name: "Test",
    media: [{ id: "m-1", label: "Aurora.mp4" }] as unknown as ProjectSummary["media"],
    root: {
      duration_us: 2_000_000,
      tracks: [
      {
        id: "t-1",
        kind: "Video",
        label: "B-Roll",
        enabled: true,
        locked: false,
        muted: false,
        solo: false,
        role: null,
        transient: false,
        layers: [layer("l-a", "Interview A"), layer("l-b", null, "Ember.mp4")],
      },
      {
        id: "t-2",
        kind: "Video",
        label: null,
        enabled: true,
        locked: true,
        muted: false,
        solo: false,
        role: null,
        transient: false,
        layers: [],
      },
    ] as unknown as CompositionSummary["tracks"],
    },
  });
  useProjectStore.getState().apply(summary);
}

afterEach(() => {
  useProjectStore.getState().apply(null);
});

describe("formatCommandError — curated tier", () => {
  it('retime refusals retain collision names and limits in English and Chinese', async () => {
    seedStore();
    await i18n.changeLanguage('zh-CN');
    try {
      const out = formatCommandError({ error: 'RetimeRejected', reason: {
        kind: 'Collision', layer_id: 'l-a', blocking_layer_id: 'l-b',
        maximum_duration_us: 1_000_000, minimum_rate: { num: 2, den: 3 },
      } });
      expect(out.message).toContain('“Interview A” would overlap “Ember.mp4”');
      expect(out.message).toContain('Maximum duration: 00:00:01:00; minimum speed: ≈0.66666667×');
      const local = i18n.t(out.i18n_key!, out.i18n_args!);
      expect(local).toContain('“Interview A”会与“Ember.mp4”重叠');
      expect(local).toContain('最大时长：00:00:01:00');
    } finally { await i18n.changeLanguage('en-US'); }
  });

  it('names a collision without inventing limits when no positive free span exists', () => {
    seedStore();
    const out = formatCommandError({ error: 'RetimeRejected', reason: {
      kind: 'Collision', layer_id: 'l-a', blocking_layer_id: 'l-b',
      maximum_duration_us: null, minimum_rate: null,
    } });
    expect(out.message).toContain('“Interview A” would overlap “Ember.mp4”');
    expect(out.message).not.toContain('Maximum duration');
    expect(out.message).not.toContain('null');
  });

  it.each(['Locked', 'SilencePadded'])('names the clip behind a %s retime refusal', (kind) => {
    seedStore();
    const out = formatCommandError({ error: 'RetimeRejected', reason: { kind, layer_id: 'l-b' } });
    expect(out.message).toContain('“Ember.mp4”');
  });

  it('identifies the conflicting transition by its participants', () => {
    seedStore();
    const summary = structuredClone(useProjectStore.getState().summary!);
    summary.compositions[summary.root_id]!.transitions.push({
      id: 'tr', from_layer: 'l-a', to_layer: 'l-b', duration_us: 500_000,
      extended_us: 0, kind: { kind: 'Crossfade' },
    });
    useProjectStore.getState().apply(summary);
    const out = formatCommandError({ error: 'RetimeRejected', reason: { kind: 'Transition', transition_id: 'tr' } });
    expect(out.message).toContain('transition “Interview A → Ember.mp4”');
    expect(out.message).not.toContain('minimum speed');
  });

  it("a transition that would not fit says so in the editor's words, in each language", () => {
    seedStore();
    const out = formatCommandError({
      error: "ValidationFailed",
      detail: { rule: "TransitionDurationOutOfRange", transition: null, duration: 1_500_000 },
    });
    expect(out.level).toBe("error");
    expect(out.i18n_key).toBe("errors.transition_duration_out_of_range");
    expect(out.message).toBe("The transition can't be 1.50s long: the clips at this cut don't have that much room.");
    for (const lng of ["en-US", "zh-CN"]) expect(i18n.exists(out.i18n_key!, { lng }), lng).toBe(true);
  });

  it("a transition the sound crossfade at its cut has no room to grow by speaks of the duration asked for", () => {
    seedStore();
    const out = formatCommandError({
      error: "ValidationFailed",
      detail: { rule: "TransitionDurationOutOfRange", transition: "tr", duration: 2_500_000, requested: 1_000_000 },
    });
    expect(out.i18n_key).toBe("errors.transition_duration_out_of_range");
    expect(out.message).toBe(
      "The transition can't be 1.00s long: the sound crossfade at this cut grows with it, and its sound clips don't have that much room.",
    );
    const plain = formatCommandError({
      error: "ValidationFailed",
      detail: { rule: "TransitionDurationOutOfRange", transition: null, duration: 1_000_000 },
    });
    expect(i18n.t(out.i18n_key!, { ...out.i18n_args, lng: "zh-CN" })).not.toBe(
      i18n.t(plain.i18n_key!, { ...plain.i18n_args, lng: "zh-CN" }),
    );
  });

  it("an edit that would break another transition names that transition by its clips", () => {
    seedStore();
    const summary = structuredClone(useProjectStore.getState().summary!);
    summary.compositions[summary.root_id]!.transitions.push({
      id: 'tr', from_layer: 'l-a', to_layer: 'l-b', duration_us: 500_000,
      extended_us: 0, kind: { kind: 'Crossfade' },
    });
    useProjectStore.getState().apply(summary);
    const out = formatCommandError({
      error: "ValidationFailed",
      detail: { rule: "TransitionDurationMismatch", transition: "tr", duration: 500_000, overlap: 1_500_000 },
    });
    expect(out.i18n_key).toBe("errors.transition_duration_mismatch");
    expect(out.message).toBe(
      "This would break the transition “Interview A → Ember.mp4”: one of its clips would move without the other. Remove that transition first.",
    );
    expect(out.i18n_args).toMatchObject({ transition: "Interview A → Ember.mp4" });
    for (const lng of ["en-US", "zh-CN"]) expect(i18n.exists(out.i18n_key!, { lng }), lng).toBe(true);
  });

  it("LayerOverlap names both clips and the track", () => {
    seedStore();
    const out = formatCommandError({
      error: "ValidationFailed",
      detail: {
        rule: "LayerOverlap",
        track: "t-1",
        a: "l-a",
        a_start: 0,
        a_end: 2_000_000,
        b: "l-b",
        b_start: 1_000_000,
        b_end: 3_000_000,
      },
    });
    expect(out.level).toBe("error");
    expect(out.message).toBe(
      "Can't place “Ember.mp4” there — it would overlap “Interview A” on B-Roll.",
    );
    expect(out.i18n_key).toBe("errors.layer_overlap");
    expect(out.i18n_args).toMatchObject({
      incoming: "Ember.mp4",
      blocking: "Interview A",
      track: "B-Roll",
    });
  });

  // The refusal has to name the lane the way its header does, or the user is
  // sent looking for a row that reads differently.
  it("an unlabelled, role-less track falls back to its positional name", () => {
    seedStore();
    const out = formatCommandError({ error: "TrackLocked", track: "t-2" });
    expect(out.message).toBe("Track 2 is locked.");
  });

  it("ids the mirror can't resolve degrade to short ids, never raw uuids", () => {
    seedStore();
    const out = formatCommandError({
      error: "TrackLocked",
      track: "99999999-aaaa-4bbb-8ccc-000000000000",
    });
    expect(out.message).toBe("#99999999 is locked.");
  });

  it("MotifInUse names the Motif as the project shows it, by its id when none renders", () => {
    setProjectMotifs([{ id: "title-card", name: "Title Card", version: 1, size: [1920, 1080], default_duration_s: 4, props_schema: {} }]);
    try {
      expect(formatCommandError({ error: "MotifInUse", motif_id: "title-card", referenced_by: ["l-a", "l-b"] }).message)
        .toBe("Motif “Title Card” is used by 2 clips. Remove those clips first.");
      expect(formatCommandError({ error: "MotifInUse", motif_id: "end-slate", referenced_by: ["l-a"] }).message)
        .toBe("Motif “end-slate” is used by 1 clip. Remove the clip first.");
    } finally { setProjectMotifs(); }
  });

  it("SplitOutsideLayer renders the position as composition timecode", () => {
    seedStore();
    const out = formatCommandError({
      error: "SplitOutsideLayer",
      layer: "l-a",
      at_t: 1_500_000,
    });
    expect(out.message).toContain("Interview A");
    // 1.5 s at 30 fps → second 1, frame 15.
    expect(out.message).toMatch(/01[:.]15/);
  });

  it("a shared link that blocks a resize or a removal says so, and the add keeps its own words", () => {
    seedStore();
    const add = formatCommandError({ error: "TransitionParticipantsShareLink", from: "l-a", to: "l-b" });
    expect(add.message).toBe(
      "“Interview A” and “Ember.mp4” are in the same link — moving one drags the other, so the overlap can't open. Unlink them first.",
    );
    for (const edit of ["update", "remove"] as const) {
      const out = formatCommandError({ error: "TransitionParticipantsShareLink", from: "l-a", to: "l-b", edit });
      expect(out.i18n_key).toBe(add.i18n_key);
      expect(out.message).toBe(
        "“Interview A” and “Ember.mp4” are in the same link — moving one drags the other, so the transition can't be resized or removed. Unlink them first.",
      );
      expect(i18n.t(out.i18n_key!, { ...out.i18n_args, lng: "zh-CN" })).not.toBe(
        i18n.t(add.i18n_key!, { ...add.i18n_args, lng: "zh-CN" }),
      );
    }
  });

  it("TransitionInsufficientHandle renders available_us as seconds", () => {
    seedStore();
    const out = formatCommandError({
      error: "TransitionInsufficientHandle",
      layer: "l-a",
      available_us: 433_333,
    });
    expect(out.message).toContain("0.43s");
  });

  // Ripple delete's four. They are read in two places — the status bar after
  // the fact, and a greyed row's tooltip before it
  // (`timeline/rippleEligibility.ts`) — so what is pinned here is the sentence
  // both surfaces get, names resolved.
  describe("ripple delete", () => {
    it("RippleInsideHole names the blocking clip where it sits and omits the span", () => {
      seedStore();
      const out = formatCommandError({
        error: "RippleInsideHole",
        layer: "l-a",
        hole: { s: 0, e: 2_000_000 },
      });
      expect(out.message).toBe(
        "Can't close the gap: delete or move “Interview A” on B-Roll at 00:00:00:00 first.",
      );
      // The hole is deliberately not interpolated: a pair of timecodes mid-line
      // reads as the clip's own range, and the remedy does not depend on them.
      expect(out.i18n_args).toEqual({ layer: "“Interview A” on B-Roll at 00:00:00:00" });
    });

    it("RippleCollision names the clip in the way, where it sits", () => {
      seedStore();
      const out = formatCommandError({
        error: "RippleCollision",
        moving: "l-b",
        blocking: "l-a",
        track: "t-1",
      });
      expect(out.message).toBe(
        "Can't close the gap: move “Interview A” on B-Roll at 00:00:00:00 out of the way first.",
      );
    });

    it("RippleLockedLayer names the locked clip where it sits", () => {
      seedStore();
      const out = formatCommandError({ error: "RippleLockedLayer", layer: "l-a" });
      expect(out.message).toBe(
        "Can't close the gap: unlock “Interview A” on B-Roll at 00:00:00:00 first.",
      );
    });

    // The gap closing's refusal (docs/features.md#ripple-delete) opens with the
    // ripple's words — it greys the same row — and names the lane, since
    // the gap has no name of its own and its span was already on screen as the
    // highlight.
    it("GapNotFound names the lane the gap was on", () => {
      seedStore();
      const out = formatCommandError({
        error: "GapNotFound", track: "t-1", s: 2_000_000, e: 4_000_000,
      });
      expect(out.message).toBe(
        "Can't close the gap: the selected gap on B-Roll is no longer there.",
      );
      expect(out.i18n_key).toBe("errors.gap_not_found");
    });

    // A link has no derived name to fall back on — the timeline draws an
    // unlabelled one as a tint across the clips it holds — so the clips are
    // what the sentence can point at.
    it("RippleLinkStraddles names the link by its first member, where it sits", () => {
      const summary = summaryFixture({
        media: [{ id: "m-1", label: "Aurora.mp4" }] as unknown as ProjectSummary["media"],
        root: {
          duration_us: 2_000_000,
          links: [{ id: "lk-1", layer_ids: ["l-a", "l-b"] }],
          tracks: [
            {
              id: "t-1",
              kind: "Video",
              label: "B-Roll",
              enabled: true,
              locked: false,
              muted: false,
              solo: false,
              role: null,
              transient: false,
              layers: [
                {
                  id: "l-a", label: "Interview A", t_start_us: 0, t_end_us: 2_000_000,
                  kind: "Video", color_hint: "", enabled: true, locked: false,
                  params: { kind: "Color" }, effects: [],
                },
                {
                  id: "l-b", label: "Interview A audio", t_start_us: 0, t_end_us: 2_000_000,
                  kind: "Audio", color_hint: "", enabled: true, locked: false,
                  params: { kind: "Color" }, effects: [],
                },
              ],
            },
          ] as unknown as CompositionSummary["tracks"],
        },
      });
      useProjectStore.getState().apply(summary);
      expect(
        formatCommandError({
          error: "RippleLinkStraddles",
          link: "lk-1",
          hole: { s: 0, e: 1_000_000 },
        }).message,
      ).toBe(
        "Can't close the gap: unlink “Interview A” on B-Roll at 00:00:00:00 first.",
      );
    });

    it("degrades an unresolvable link to a short id, never a raw uuid", () => {
      seedStore();
      expect(
        formatCommandError({
          error: "RippleLinkStraddles",
          link: "99999999-aaaa-4bbb-8ccc-000000000000",
          hole: { s: 0, e: 1 },
        }).message,
      ).toContain("unlink #99999999");
    });
  });

  it("FpsLockedByContent picks the history phrasing via i18next context", () => {
    seedStore();
    const current = { num: 30, den: 1 };
    const requested = { num: 60, den: 1 };
    const live = (layer_count: number) => formatCommandError({
      error: "FpsLockedByContent",
      current,
      requested,
      layer_count,
      locked_by: "current",
    });
    expect(live(1).message).toContain("still holds 1 clip.");
    expect(live(3).message).toContain("still holds 3 clips.");
    // The translated row reads its args the same way.
    for (const n of [1, 3]) {
      const row = live(n);
      expect(i18n.getFixedT("en-US")(row.i18n_key!, row.i18n_args ?? {})).toBe(row.message);
    }
    const history = formatCommandError({
      error: "FpsLockedByContent",
      current,
      requested,
      layer_count: 0,
      locked_by: "history",
    });
    expect(history.message).toContain("undo history");
    expect(history.i18n_args).toMatchObject({ context: "history" });
  });
});

describe("formatCommandError — generic and suppressed tiers", () => {
  it("suppressed no-ops land at debug", () => {
    expect(formatCommandError({ error: "NothingToUndo" })).toEqual({
      level: "debug",
      message: "Nothing to undo",
    });
  });

  it("generic variants humanize the code and list fields", () => {
    const out = formatCommandError({
      error: "TrackPositionOutOfRange",
      position: 9,
      len: 4,
    });
    expect(out.level).toBe("error");
    expect(out.message).toBe("Track position out of range (position 9, len 4)");
    expect(out.i18n_key).toBeUndefined();
  });

  it("generic prose fields pass through whole; uuids shorten", () => {
    const prose = formatCommandError({
      error: "HistoryLocked",
      reason: "an export is writing checkpoints right now",
    });
    expect(prose.message).toContain(
      "an export is writing checkpoints right now",
    );
    const uuid = formatCommandError({
      error: "LayerNotFound",
      layer: "3f9c12ab-0000-4000-8000-000000000001",
    });
    expect(uuid.message).toBe("Layer not found (layer #3f9c12ab)");
  });

  it("non-curated validation rules compose under a Validation failed prefix", () => {
    const out = formatCommandError({
      error: "ValidationFailed",
      detail: {
        rule: "InvalidSrcRange",
        layer: "l-x",
        src_in: 5,
        src_out: 3,
      },
    });
    expect(out.message).toBe(
      "Validation failed: Invalid src range (layer l-x, src_in 5, src_out 3)",
    );
  });
});

// The whole refusal set of the cross-composition move, in one place. Nothing in
// the editor calls it yet, so only the two lane refusals a drop can hit are
// curated and the rest stay plumbing — what this pins is that every one of them
// still produces a line, and that a curated key resolves in BOTH locales rather
// than reaching the panel as its own raw key.
describe("formatCommandError — the cross-composition move's refusals", () => {
  const REFUSALS: CommandError[] = [
    { error: "InvalidArgument", field: "to_composition", detail: "the set is already in composition c-1" },
    { error: "InvalidArgument", field: "anchor_layer_id", detail: "layer l-x is not in the moving set" },
    { error: "InvalidArgument", field: "layer_ids", detail: "layer l-a would land at -500000 µs" },
    { error: "LayerNotFound", layer: "l-x" },
    { error: "CrossCompositionSet", layer: "l-a", composition: "c-1", expected: "c-2" },
    { error: "CompositionNotFound", composition: "c-1" },
    { error: "TrackNotFound", track: "t-9" },
    { error: "TrackLocked", track: "t-2" },
    { error: "GroupLockedMember", layer: "l-a" },
    { error: "ValidationFailed", detail: { rule: "CompositionCycle", path: ["c-1", "c-1"] } },
    {
      error: "ValidationFailed",
      detail: {
        rule: "LayerOverlap", track: "t-1",
        a: "l-a", a_start: 0, a_end: 2_000_000,
        b: "l-b", b_start: 0, b_end: 1_000_000,
      },
    },
  ];

  it("renders every one of them, and each curated key resolves in both locales", () => {
    seedStore();
    for (const err of REFUSALS) {
      const where = JSON.stringify(err);
      const out = formatCommandError(err);
      expect(out.level, where).toBe("error");
      expect(out.message.length, where).toBeGreaterThan(0);
      if (!out.i18n_key) continue;
      for (const lng of ["en-US", "zh-CN"]) {
        const t = i18n.getFixedT(lng);
        expect(t(out.i18n_key, out.i18n_args ?? {}), `${lng} ${out.i18n_key}`).not.toBe(out.i18n_key);
      }
    }
  });
});
