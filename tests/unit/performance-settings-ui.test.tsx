/**
 * Settings → Performance (#174, PERF-15), jsdom with a mocked background.
 * The section renders under Model provider, switching profile shows that
 * profile's keep_alive, edits are saved as overrides of the current profile
 * only, and "Reset to profile defaults" removes them. The card only ever
 * writes `performance`. Synthetic settings only.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, mergeSettings, type Settings, type SettingsPatch } from '../../src/shared/types/settings';
import { sanitize } from '../../src/storage/settings/SettingsStore';

const state: { settings: Settings; patches: SettingsPatch[]; rerender: () => void } = { settings: DEFAULT_SETTINGS, patches: [], rerender: () => undefined };
const updateSettings = vi.fn(async (patch: SettingsPatch) => {
  state.patches.push(patch);
  state.settings = sanitize(mergeSettings(state.settings, patch));
  state.rerender();
});

vi.mock('../../src/ui/hooks/useBackground', () => ({ useBackground: () => ({ settings: state.settings, updateSettings }) }));
vi.mock('../../src/security/permissions/HostPermissionManager', () => ({ hostPermissions: () => ({ listGranted: async () => [], revoke: async () => undefined }) }));
const { stub } = vi.hoisted(() => ({ stub: (name: string) => async () => ({ [name]: () => <div data-stub={name} /> }) }));
vi.mock('../../src/ui/components/ProviderSettings', stub('ProviderSettings'));
vi.mock('../../src/ui/components/GoogleSettings', stub('GoogleSettings'));
vi.mock('../../src/ui/components/ResearchSessions', stub('ResearchSessions'));
vi.mock('../../src/ui/components/MemorySettings', stub('MemorySettings'));
vi.mock('../../src/ui/components/diagnostics/DiagnosticsLink', stub('DiagnosticsLink'));
vi.mock('../../src/ui/components/BuildInfoCard', stub('BuildInfoCard'));
vi.mock('../../src/ui/components/DiagnosticsSettings', stub('DiagnosticsSettings'));

const { SettingsPage } = await import('../../src/ui/pages/SettingsPage');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  state.settings = DEFAULT_SETTINGS;
  state.patches = [];
  updateSettings.mockClear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  state.rerender = () => root.render(<SettingsPage />);
  await act(async () => root.render(<SettingsPage />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const section = () => host.querySelector<HTMLElement>('[data-testid="performance-settings"]')!;
const select = () => section().querySelector<HTMLSelectElement>('select[aria-label="Performance profile"]')!;
const keepAlive = () => section().querySelector<HTMLInputElement>('input[aria-label="Keep model loaded (minutes)"]')!;
const resetButton = () => [...section().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Reset to profile defaults')!;

async function choose(profile: string) {
  await act(async () => {
    const s = select();
    s.value = profile;
    s.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
async function typeKeepAlive(v: string) {
  await act(async () => {
    const i = keepAlive();
    i.value = v;
    i.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
}

describe('Settings → Performance', () => {
  it('renders right after Model provider, apart from the security cards, defaulting to Balanced (10 min)', () => {
    expect(section()).toBeTruthy();
    const order = [...host.querySelectorAll('[data-stub="ProviderSettings"], [data-testid="performance-settings"]')].map((e) => e.getAttribute('data-stub') ?? 'performance');
    expect(order).toEqual(['ProviderSettings', 'performance']);
    expect(select().value).toBe('balanced');
    expect([...select().options].map((o) => o.value)).toEqual(['fast', 'balanced', 'advanced']);
    expect(keepAlive().value).toBe('10');
    expect(resetButton().disabled).toBe(true);
    // No security control lives inside the Performance section.
    expect(section().querySelector('input[type="radio"]')).toBeNull();
    expect(section().textContent).not.toMatch(/Allowlist|Blocklist|Send page text|Send screenshots/);
  });

  it('switching to Fast persists the profile and shows 30 min', async () => {
    await choose('fast');
    expect(state.patches).toEqual([{ performance: { profile: 'fast', overrides: {} } }]);
    expect(state.settings.performance).toEqual({ profile: 'fast' });
    expect(select().value).toBe('fast');
    expect(keepAlive().value).toBe('30');
    await choose('advanced');
    expect(keepAlive().value).toBe('5');
  });

  it('edits are overrides of the current profile only; invalid input is not saved; reset removes them', async () => {
    await choose('fast');
    await typeKeepAlive('45');
    expect(state.settings.performance).toEqual({ profile: 'fast', overrides: { fast: { keepAliveMinutes: 45 } } });
    expect(keepAlive().value).toBe('45');
    expect(resetButton().disabled).toBe(false);

    const saved = state.patches.length;
    for (const bad of ['121', '-1', '1.5', 'abc', '']) await typeKeepAlive(bad);
    expect(state.patches).toHaveLength(saved);
    expect(keepAlive().value).toBe('45');

    await choose('balanced');
    expect(keepAlive().value).toBe('10');
    await choose('fast');
    expect(keepAlive().value).toBe('45');

    await act(async () => resetButton().click());
    expect(state.settings.performance).toEqual({ profile: 'fast' });
    expect(keepAlive().value).toBe('30');
  });

  it('a toggle saves an override, and the card writes nothing but performance', async () => {
    await choose('advanced');
    const toggle = [...section().querySelectorAll('label.toggle')].find((l) => /only the tools/.test(l.textContent ?? ''))!.querySelector('input')!;
    expect(toggle.checked).toBe(false);
    await act(async () => toggle.click());
    expect(state.settings.performance).toEqual({ profile: 'advanced', overrides: { advanced: { pruneTools: true } } });
    for (const p of state.patches) expect(Object.keys(p)).toEqual(['performance']);
  });
});
