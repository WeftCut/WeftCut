// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { APP_SETTINGS_DEFAULTS, type AppSettings } from '../../shared/app-settings';
import { LAYOUT_THEMES, type LayoutTheme } from '../../shared/layout-theme';
import { useAppSettingsStore, wireAppSettingsStream, setAppSettings } from './appSettingsStore';

const mocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), listen: vi.fn() }));
vi.mock('../ipc', () => ({
  APP_SETTINGS_EVENTS: { changed: 'app_settings:changed' },
  appSettingsGet: mocks.get, appSettingsSet: mocks.set,
}));
vi.mock('@/bridge/events', () => ({ listen: mocks.listen }));
vi.mock('../search/searchIndexStore', () => ({ onDescribeViewChanged: vi.fn() }));

afterEach(() => {
  useAppSettingsStore.getState().hydrate(APP_SETTINGS_DEFAULTS);
  vi.clearAllMocks();
});

it('applies the saved theme at boot, a local edit and an external settings event to portal ancestors', async () => {
  let changed!: (event: { payload: AppSettings }) => void;
  mocks.listen.mockImplementation(async (_name, callback) => { changed = callback; return () => {}; });
  mocks.get.mockResolvedValue({ ...APP_SETTINGS_DEFAULTS, language: 'en-US', layout_theme: '2k-wide' });
  const stop = await wireAppSettingsStream();
  const root = document.documentElement;
  const expectApplied = (theme: LayoutTheme) => {
    expect(root.dataset.layoutTheme).toBe(theme);
    expect(root.style.getPropertyValue('--layout-font-scale')).toBe(String(LAYOUT_THEMES[theme].fontScale));
    expect(root.style.getPropertyValue('--layout-width-scale')).toBe(String(LAYOUT_THEMES[theme].widthScale));
  };
  expectApplied('2k-wide');
  mocks.set.mockResolvedValue({ ...APP_SETTINGS_DEFAULTS, layout_theme: '4k-standard' });
  await setAppSettings({ layout_theme: '4k-standard' });
  expectApplied('4k-standard');
  changed({ payload: { ...APP_SETTINGS_DEFAULTS, layout_theme: '1080p-standard' } });
  expectApplied('1080p-standard');
  stop();
});
