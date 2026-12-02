import { afterEach, expect, it, vi } from 'vitest';
import type { DockviewApi } from 'dockview-react';
import { applyLayoutTheme, getUiScale } from '../settings/layoutTheme';
import { UI_METRICS } from '../settings/uiMetrics';
import { wirePanelConstraints } from './panelConstraints';
import { PANEL_REGISTRY, panelMinimum, stripThickness } from './panelRegistry';

/** The floor of a Group holding Media and Preview: the larger baseline on each
 *  axis, scaled. */
function mediaPreviewFloor(scale: number) {
  const { media, preview } = PANEL_REGISTRY;
  return {
    minimumWidth: Math.round(Math.max(media.minimumWidth, preview.minimumWidth) * scale),
    minimumHeight: Math.round(Math.max(media.minimumHeight, preview.minimumHeight) * scale),
  };
}

afterEach(() => applyLayoutTheme('1080p-standard'));

it('updates group floors on scale, restore and window resize without a relayout loop', () => {
  let layout: () => void = () => {};
  const setConstraints = vi.fn(() => layout());
  const group = { panels: [{ id: 'media' }, { id: 'preview' }], api: { setConstraints } };
  const api = { width: 3000, height: 1800, groups: [group],
    onDidLayoutChange: (listener: () => void) => { layout = listener; return { dispose: () => { layout = () => {}; } }; } };
  const stop = wirePanelConstraints(api as unknown as DockviewApi);
  try {
    applyLayoutTheme('4k-wide');
    const scale = getUiScale();
    expect(scale).toBeGreaterThan(1);
    expect(setConstraints).toHaveBeenLastCalledWith(mediaPreviewFloor(scale));
    expect(setConstraints).toHaveBeenCalledTimes(1);
    expect(panelMinimum('media')).toEqual({
      minimumWidth: Math.round(PANEL_REGISTRY.media.minimumWidth * scale),
      minimumHeight: Math.round(PANEL_REGISTRY.media.minimumHeight * scale),
    });
    expect(stripThickness()).toBe(Math.round(UI_METRICS.dock.stripThickness * scale));
    // A restored tree has fresh group objects, even at the same scale.
    api.groups = [{ ...group }];
    layout();
    expect(setConstraints).toHaveBeenCalledTimes(2);
    // A window too small for the scaled floors relaxes them to the baselines.
    api.width = 1000;
    api.height = 720;
    layout();
    expect(setConstraints).toHaveBeenLastCalledWith(mediaPreviewFloor(1));
    api.width = 3000;
    api.height = 1800;
    layout();
    expect(setConstraints).toHaveBeenLastCalledWith(mediaPreviewFloor(scale));
    applyLayoutTheme('1080p-standard');
    expect(setConstraints).toHaveBeenLastCalledWith(mediaPreviewFloor(1));
    expect(stripThickness()).toBe(UI_METRICS.dock.stripThickness);
    const count = setConstraints.mock.calls.length;
    layout();
    expect(setConstraints).toHaveBeenCalledTimes(count);
  } finally { stop(); }
});
