/** Settings → Projects (#344), jsdom over the real routes and an in-memory repository. Synthetic projects only. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeProject } from '../../src/background/projectRoutes';
import { fromForm, toForm } from '../../src/ui/components/projectForm';
import type { ProjectRequest } from '../../src/shared/types/projectMessages';
import { config, NAMES, setup } from '../projectFixtures';

let s: Awaited<ReturnType<typeof setup>>;
vi.mock('../../src/ui/hooks/useBackground', () => ({ useBackground: () => ({ activeTab: { tab: { id: 1 } } }) }));
vi.mock('../../src/ui/api/client', () => ({ request: (req: ProjectRequest) => routeProject(req, s.service) }));
const { ProjectSettings } = await import('../../src/ui/components/ProjectSettings');
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
beforeEach(async () => {
  s = await setup({ readAccount: async () => ({ matches: 1, text: 'Synthetic Editor One' }), accountWaitMs: 0 });
  await s.service.select(s.ids.alpha);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<ProjectSettings />));
  await settle();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const press = async (label: string) => {
  const b = [...host.querySelectorAll('button')].find((x) => x.textContent === label);
  if (!b) throw new Error(`no button "${label}" in: ${host.textContent}`);
  await act(async () => b.click());
  await settle();
};

describe('ProjectSettings', () => {
  it('previews a run with everything the owner has to see, then approves and starts it', async () => {
    await press('Preview run');
    const text = host.querySelector('[data-testid=run-preview]')!.textContent!;
    for (const part of ['Synthetic alpha: Production (production)', 'Excluded: /admin, /users/*/edit', 'Will: Read pages; Open pages; Take screenshots', 'Change data (submit, save, delete) (Not allowed in Production.)', 'At most 3 pages, 6 actions and 10 minutes', 'Model: not used', 'Repository: synthetic-alpha/site', 'Worksheets: Findings']) expect(text).toContain(part);
    await press('Approve this run');
    await press('Start on the active tab');
    expect(host.querySelector('[data-testid=run-plan]')!.textContent).toContain('running');
    await press('Cancel run');
    expect((await s.service.plans(s.ids.alpha)).map((p) => p.status)).toEqual(['cancelled']);
  });

  it('shows a refused approval when the configuration changed after the preview', async () => {
    await press('Preview run');
    await s.edit('alpha', { icp: [] });
    await press('Approve this run');
    expect(host.querySelector('[role=alert]')!.textContent).toContain('Review it again');
    expect((await s.service.plans(s.ids.alpha)).map((p) => p.status)).toEqual(['stale']);
  });

  it('clones into an inactive project, which offers no run', async () => {
    await press('Clone');
    expect(host.querySelector('option:checked')!.textContent).toBe('Synthetic alpha (copy) (inactive)');
    expect(host.querySelector('[data-testid=run-planner]')).toBeNull();
    await press('Edit');
    await press('Validate');
    expect(host.querySelector('[role=alert]')!.textContent).toContain('already used by "Synthetic alpha"');
  });

  it('remembers the account shown on the page only when the owner asks, and shows the check in the preview', async () => {
    const type = async (el: HTMLInputElement, value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const field = () => [...host.querySelectorAll('fieldset')].find((x) => x.textContent!.includes('Signed-in account: Editor'))!.querySelector('input')!;
    await press('Edit');
    await type(field(), '#account');
    await press('Save project');
    expect(host.querySelector('[role=alert]')!.textContent).toContain('not remembered yet');
    await press('Remember the account');
    expect(host.textContent).toContain('“Synthetic Editor One”');
    await press('Save project');
    const role = (await s.service.list()).projects.find((p) => p.id === s.ids.alpha)!.config.roles[0]!;
    expect(role.signedIn).toEqual({ selector: '#account', mark: expect.stringMatching(/^[0-9a-f]{32}\.[0-9a-f]{64}$/) });
    // Another selector needs a new look at the page.
    await press('Edit');
    await type(field(), '#other');
    expect(host.textContent).toContain('Not checked yet');
    await press('Close');
    const select = [...host.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.value === 'editor'))!;
    await act(async () => {
      select.value = 'editor';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await press('Preview run');
    // The preview involves asynchronous digest/storage work: wait for the real
    // result rather than relying on the fixed 10 ms after the click.
    await vi.waitFor(async () => {
      await settle();
      expect(host.querySelector('[data-testid=run-preview]')?.textContent).toContain('another one stops the run');
    }, { timeout: 2_000, interval: 20 });
  });

  it('the text form keeps every field', () => {
    const marked = config('alpha', { roles: [{ id: 'editor', label: 'Editor', accountRef: 'alpha-editor', signedIn: { selector: '#a', mark: `${'0'.repeat(32)}.${'1'.repeat(64)}` } }] });
    expect(fromForm(toForm(marked))).toEqual(marked);
    expect(fromForm({ ...toForm(marked), roles: 'editor | Editor | other-account' })).toMatchObject({ roles: [{ accountRef: 'other-account' }] });
    expect(JSON.stringify(fromForm({ ...toForm(marked), roles: 'editor | Editor | other-account' }))).not.toContain('signedIn');
    for (const n of NAMES) expect(fromForm(toForm(config(n)))).toEqual(config(n));
    const wide = config('alpha', { environments: [{ id: 'p', label: 'P', kind: 'test', sites: [{ origin: 'https://alpha.example.test', includeSubdomains: true }] }] });
    expect(fromForm(toForm(wide))).toEqual(wide);
    expect(fromForm({ ...toForm(wide), limits: { maxPages: '', maxActions: '1', maxMinutes: '1', maxModelCalls: '1' } })).toMatchObject({ limits: { maxPages: null } });
  });
});
