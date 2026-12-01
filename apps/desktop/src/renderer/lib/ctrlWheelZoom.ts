// The one rule for a Ctrl-chorded wheel event, shared by the timeline
// (`timeline/hooks/useTimelineView.ts`) and the preview
// (`preview/previewViewGestures.ts`), so a pinch and a Ctrl+wheel notch mean
// the same zoom in both panels.
//
// Two devices arrive on this one event. A trackpad PINCH has no gesture event
// outside Safari: Chromium synthesizes each frame of it onto the wheel with
// `ctrlKey` set. A mouse wheel turned with Ctrl held is the conventional zoom
// chord. Nothing on the event tells them apart, and the size of the delta does
// not either: a fast pinch frame can exceed a slow wheel's notch.

/// Chromium encodes a pinch frame that scales by `s` as a wheel event with
/// `deltaY = -PINCH_DELTA_PER_LN_SCALE · ln(s)`
/// (`touchpad_pinch_event_queue.cc` in Chromium's input code). Dividing by the
/// same number inverts the encoding, so a pinch follows the fingers 1:1.
export const PINCH_DELTA_PER_LN_SCALE = 100;

/// The most ONE Ctrl-chorded event may scale by, either way. A pinch frame
/// reaches it only at about 22 px of travel, so it mostly limits a mouse
/// notch: about 100 px, which the pinch encoding alone would read as 2.7×.
/// Empirical: chosen by feel on a trackpad and a mouse in both panels.
export const CTRL_WHEEL_MAX_STEP_RATIO = 1.25;

/// The ratio one Ctrl-chorded wheel event scales a view by. `deltaPx` is the
/// event's vertical travel in CSS pixels; negative zooms in.
export function ctrlWheelZoomRatio(deltaPx: number): number {
  const ratio = Math.exp(-deltaPx / PINCH_DELTA_PER_LN_SCALE);
  return Math.min(CTRL_WHEEL_MAX_STEP_RATIO, Math.max(1 / CTRL_WHEEL_MAX_STEP_RATIO, ratio));
}
