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
  s = await setup();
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

  it('the text form keeps every field', () => {
    for (const n of NAMES) expect(fromForm(toForm(config(n)))).toEqual(config(n));
    const wide = config('alpha', { environments: [{ id: 'p', label: 'P', kind: 'test', sites: [{ origin: 'https://alpha.example.test', includeSubdomains: true }] }] });
    expect(fromForm(toForm(wide))).toEqual(wide);
    expect(fromForm({ ...toForm(wide), limits: { maxPages: '', maxActions: '1', maxMinutes: '1', maxModelCalls: '1' } })).toMatchObject({ limits: { maxPages: null } });
  });
});
