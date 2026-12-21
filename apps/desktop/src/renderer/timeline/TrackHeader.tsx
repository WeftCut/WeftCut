import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { tryMutate } from "../errors/tryMutate";
import { ChevronDown, ChevronRight, Eye, EyeOff, GripVertical, Lock, LockOpen, Music } from "lucide-react";
import { deleteTrack, renameTrack, updateTrackFlags, type TrackSummary } from "../ipc";
import { AppInput } from "../components/AppInput";
import { trackDisplayName } from "../lib/trackName";
import { handCaretToEditor } from "../menu/Menu";
import { useComposition } from "../state/projectStore";
import { trackHeaderControls } from "./geometry";
import { beginTrackRename, endRename, useEditingTrackId } from "./renameStore";
import { TrackContextMenu } from "./TrackContextMenu";
import { useCloseOnAnchorMove } from "./contextMenuAnchor";
import type { TrackMove } from "./trackReorder";
import { modKeyHeld, modKeyLabel } from "../platform";
import { activeTrackSolo } from "../../shared/trackAudio";
import { AppIcon } from "@/components/AppIcon";

export interface TrackOrdering {
  disabled: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onDragStart: (event: React.PointerEvent) => void;
  onMove: (move: TrackMove) => Promise<void>;
}

function FlagButton({ active, activeClass, label, onToggle, children }: {
  active: boolean;
  activeClass: string;
  label: string;
  onToggle: (event: React.MouseEvent<HTMLButtonElement>) => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      onClick={onToggle}
      className={`inline-flex size-[calc(18*var(--ui-px))] items-center justify-center rounded-[4px] text-[length:var(--font-size-fine)] font-semibold transition-colors ${
        active ? activeClass : "text-muted-foreground/60 hover:bg-secondary hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}

/// One sticky header cell per track row: name and output, audio and lock
/// toggles. Flag changes go through the unrecorded `update_track_flags`
/// path (never enter undo history) while the name goes through the RECORDED
/// `rename_track`, so one undo can revert a name without touching a control the
/// editor set; `onMutated` re-fetches the summary.
/// pointerdown must not bubble into the timeline root's seek path.
export function TrackHeader({ compositionId, track, height, isRevealed, isExpanded, hasKeyframes, onToggleExpand, onMutated, ordering }: {
  ordering?: TrackOrdering | undefined;
  /// The composition this header's timeline shows, from the Panel that renders
  /// it — a lane's number counts within its own timeline, and two timelines can
  /// stand open at once.
  compositionId: string | null;
  track: TrackSummary;
  height: number;
  isRevealed: boolean;
  /// True when this track's keyframe sub-lanes are expanded (twirl points down).
  isExpanded: boolean;
  /// True when at least one layer on the track has a keyframed property —
  /// the twirl is disabled (grayed) otherwise.
  hasKeyframes: boolean;
  onToggleExpand: () => void;
  onMutated: () => Promise<void>;
}) {
  const { t } = useTranslation();
  // The name a lane's positional number counts against is its slot in the
  // COMPOSITION's own track vector, read from the mirror rather than from the
  // rows this header renders beside: the timeline's row list is filtered in
  // A/B Roll, so numbering off it would renumber every lane when the user
  // toggles the filter.
  const tracks = useComposition(compositionId)?.tracks;
  const name = trackDisplayName(track, tracks ?? [], t);
  const toggle = async (patch: Parameters<typeof updateTrackFlags>[1]) => {
    if (await tryMutate(() => updateTrackFlags(track.id, patch), "Update track flag")) {
      await onMutated();
    }
  };
  const controls = trackHeaderControls(track);
  const isAudioLane = controls.hasAudio && !controls.showEye;

  const showAudio = controls.hasAudio || track.muted || track.solo;
  const silencedBySolo = controls.hasAudio && !track.muted && !track.solo && tracks?.some(activeTrackSolo);

  const isEditing = useEditingTrackId() === track.id;
  const [draft, setDraft] = useState("");
  const [menu, setMenu] = useState<{ x: number; y: number; anchor: HTMLElement } | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!isEditing) return;
    setDraft(track.label ?? "");
    // preventScroll: the header column sits inside the timeline's scroll
    // container, so a plain focus() would scroll this row into view and jolt
    // the timeline out from under the pointer.
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [isEditing, track.id, track.label]);

  // Close the menu when the header moves under it: the popup is anchored to
  // fixed cursor coordinates. Movement, not any scroll event — see
  // `useCloseOnAnchorMove` for the one its own opening fires.
  const closeMenu = useCallback(() => setMenu(null), []);
  useCloseOnAnchorMove(menu?.anchor ?? null, closeMenu);

  const commitRename = () => {
    const next = draft.trim();
    endRename();
    if (next === (track.label ?? "")) return;
    // A cleared field commits `null`, which restores the DERIVED name — the
    // deliberate difference from the layer rename, where an empty value
    // abandons the edit instead. A lane's derived name is a meaningful default
    // the editor needs a route back to, and a layer has no equivalent
    // (docs/data-model.md#track). Do not "fix" the inconsistency.
    void (async () => {
      if (await tryMutate(() => renameTrack(track.id, next === "" ? null : next), "Rename track")) {
        await onMutated();
      }
    })();
  };
  return (
    <div
      data-testid="track-header"
      // What a walkthrough step naming this track points at
      // (`walkthrough/anchors.ts`); the lane carries the id too.
      data-track-header=""
      data-track-id={track.id}
      className="flex items-center gap-1 border-b border-border-soft px-1.5"
      style={{ height }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setMenu({ x: e.clientX, y: e.clientY, anchor: e.currentTarget });
      }}
    >
      {ordering && (
        <button type="button" data-testid="track-reorder-grip"
          className="inline-flex h-6 w-3 shrink-0 touch-none items-center justify-center text-muted-foreground/60 hover:text-foreground cursor-grab disabled:cursor-default disabled:opacity-25"
          disabled={ordering.disabled}
          aria-label={t("timeline.reorder_track", { name })}
          title={ordering.disabled ? t(track.role === "a-roll" || track.role === "b-roll" ? "timeline.reorder_track_reserved" : "timeline.reorder_track_locked") : t("timeline.reorder_track", { name })}
          onPointerDown={(e) => { e.stopPropagation(); ordering.onDragStart(e); }}>
          <AppIcon icon={GripVertical} size="body" aria-hidden />
        </button>
      )}
      <button
        type="button"
        data-testid="kf-lane-twirl"
        className="inline-flex size-[calc(14*var(--ui-px))] shrink-0 items-center justify-center rounded-[4px] text-muted-foreground/60 transition-colors enabled:hover:bg-secondary enabled:hover:text-foreground disabled:opacity-30"
        disabled={!hasKeyframes}
        aria-label={t("timeline.toggle_keyframe_lanes", { defaultValue: "Expand keyframe lanes" })}
        aria-expanded={isExpanded}
        onClick={onToggleExpand}
      >
        {isExpanded ? <AppIcon icon={ChevronDown} size="body" aria-hidden /> : <AppIcon icon={ChevronRight} size="body" aria-hidden />}
      </button>
      {isAudioLane && (
        <AppIcon icon={Music} size="caption" aria-hidden className="shrink-0 text-muted-foreground/70" />
      )}
      {isEditing ? (
        <AppInput
          ref={inputRef}
          className="min-w-0 flex-1"
          value={draft}
          ariaLabel={t("timeline.rename_track_label", { label: name, defaultValue: "Rename {{label}}" })}
          onValueChange={setDraft}
          onBlur={commitRename}
          onKeyDown={(e) => {
            // The header's own handlers stop clicks from reaching the timeline
            // root; keystrokes need the same, or typing drives the shortcuts.
            e.stopPropagation();
            if (e.key === "Enter") {
              e.preventDefault();
              commitRename();
            } else if (e.key === "Escape") {
              e.preventDefault();
              endRename();
            }
          }}
        />
      ) : (
        <span
          data-testid="track-header-name"
          className={`min-w-0 flex-1 truncate text-[length:var(--font-size-caption)] font-medium text-muted-foreground transition-opacity${track.enabled ? "" : " opacity-45"}`}
          title={name}
          onDoubleClick={() => beginTrackRename(track.id)}
        >
          {name}
          {isRevealed && <span className="font-medium text-blue-400/70"> (revealed)</span>}
        </span>
      )}
      <div className="flex shrink-0 items-center">
        {controls.showEye && (
          <FlagButton
            active={!track.enabled}
            activeClass="bg-secondary text-foreground"
            label={t(track.enabled ? "timeline.track_eye_hint" : "timeline.track_restore_hint")}
            onToggle={() => toggle({ enabled: !track.enabled })}
          >
            {track.enabled ? <AppIcon icon={Eye} size="caption" aria-hidden /> : <AppIcon icon={EyeOff} size="caption" aria-hidden />}
          </FlagButton>
        )}
        {showAudio && (
          <>
            <FlagButton
              active={track.muted}
              activeClass="bg-red-500/20 text-red-300"
              label={t(silencedBySolo ? "timeline.track_silenced_hint" : "timeline.track_mute_hint", { name })}
              onToggle={() => toggle({ muted: !track.muted })}
            >
              <span className={silencedBySolo ? "text-red-300/70" : undefined}>M</span>
            </FlagButton>
            <FlagButton
              active={track.solo}
              activeClass="bg-amber-500/25 text-amber-300"
              label={t("timeline.track_solo_hint", { name, mod: modKeyLabel() })}
              onToggle={(e) => toggle(modKeyHeld(e) ? { solo: true, exclusiveSolo: true } : { solo: !track.solo })}
            >
              S
            </FlagButton>
          </>
        )}
        <FlagButton
          active={track.locked}
          activeClass="bg-secondary text-foreground"
          label={t("timeline.track_lock_hint", { defaultValue: "Lock this track against edits" })}
          onToggle={() => toggle({ locked: !track.locked })}
        >
          {track.locked ? <AppIcon icon={Lock} size="caption" aria-hidden /> : <AppIcon icon={LockOpen} size="caption" aria-hidden />}
        </FlagButton>
      </div>
      {menu && (
        <TrackContextMenu
          ordering={ordering}
          x={menu.x}
          y={menu.y}
          canDelete={track.role !== "a-roll" && track.role !== "b-roll"}
          onDelete={async () => {
            setMenu(null);
            if (await tryMutate(() => deleteTrack(track.id), "Delete track")) {
              await onMutated();
            }
          }}
          onClose={() => setMenu(null)}
          onRename={() => {
            setMenu(null);
            // See `contextMenuFinalFocus`: without this the menu's focus
            // return blurs the field, and the field commits on blur.
            handCaretToEditor();
            beginTrackRename(track.id);
          }}
        />
      )}
    </div>
  );
}
