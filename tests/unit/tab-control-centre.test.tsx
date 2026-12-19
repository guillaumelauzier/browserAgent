/**
 * Research tab control centre UI (jsdom, mocked background, synthetic tabs):
 * tabs grouped by project with provider badges, the active tab, titles,
 * domains and URLs; selection by project, provider and role; per-session
 * pause; selected-tab start asks first; a generic agent task is one startTask
 * per selected tab; the emergency stop calls the existing route.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTabInventory, projectResearchView, type TabCentreView } from '../../src/research/loop/tabInventory';
import type { SessionTabProject } from '../../src/research/loop/SessionTabPlan';
import type { LoopProjectDetail } from '../../src/research/loop/types';

const request = vi.fn();
vi.mock('../../src/ui/api/client', () => ({ request: (req: unknown) => request(req), subscribe: () => () => undefined }));
const { TabControlCentre } = await import('../../src/ui/components/loop/TabControlCentre');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = (id: string) => `https://chatgpt.com/c/synthetic-${id}`;
const P = (id: string) => `https://www.perplexity.ai/search/synthetic-${id}`;
const G = (id: string) => `https://gemini.google.com/app/synthetic-${id}`;

const projects: SessionTabProject[] = ['pa', 'pb'].map((id, i) => ({
  id,
  name: `Project ${'AB'[i]}`,
  enabled: true,
  sessions: [
    { projectId: id, sessionId: 'coordinator', platform: 'chatgpt', url: C(`${id}-coord`), enabled: true, role: 'coordinator', label: 'ChatGPT' },
    { projectId: id, sessionId: 'perplexity', platform: 'perplexity', url: P(`${id}-p`), enabled: true, role: 'researcher', label: 'Perplexity' },
    { projectId: id, sessionId: 'gemini', platform: 'gemini', url: G(`${id}-g`), enabled: true, role: 'researcher', label: 'Gemini' },
  ],
}));

function view(): TabCentreView {
  const tabs = [
    { id: 1, url: C('pa-coord'), title: 'Project A coordinator', active: true },
    { id: 2, url: P('pa-p'), title: 'Synthetic search', active: false },
    { id: 3, url: G('pb-g'), title: 'Synthetic Gemini', active: false },
    { id: 4, url: 'https://example.test/news', title: 'Unrelated page', active: false },
  ];
  const inventory = buildTabInventory({ tabs, projects });
  const detail = (id: string) =>
    ({
      project: { id, status: id === 'pa' ? 'running' : 'draft', orchestration: { registryProjectId: `prj-${id}`, linkedAt: 1 }, ...(id === 'pa' && { sessionPauses: { perplexity: { at: 1 } } }) },
      turns: [],
      rounds: [],
      assignments: [],
      events: [],
    }) as unknown as LoopProjectDetail;
  return {
    inventory,
    confirmAbove: 12,
    projects: projects.map((p) => ({
      id: p.id,
      name: p.name,
      loopStatus: p.id === 'pa' ? 'running' : 'draft',
      linked: false,
      archived: false,
      sessions: p.sessions.map((s) => ({ sessionId: s.sessionId, label: s.label!, role: s.role!, platform: s.platform, enabled: true })),
      research: projectResearchView(detail(p.id), p.sessions.map((s) => s.sessionId)),
      gate: { allowed: false, reasons: ['synthetic'] },
    })),
  };
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  request.mockReset();
  request.mockImplementation(async (r: { type: string }) => {
    if (r.type === 'loopTabsInventory') return view();
    if (r.type === 'loopTabsRun') return { results: [], refused: [] };
    if (r.type === 'loopEmergencyStop') return { stopped: ['pa'], failed: [] };
    if (r.type === 'loopTabsPauseSession') return {};
    if (r.type === 'startTask') return { id: 'task-synthetic' };
    return undefined;
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));
const byTestId = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const click = (el: Element | null) => act(() => (el as HTMLElement).click());
const setValue = (id: string, value: string) =>
  act(() => {
    const el = byTestId(id) as HTMLInputElement | HTMLSelectElement;
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
const checked = () => [...host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].filter((c) => c.checked).map((c) => c.dataset.testid);
const render = async () => {
  await act(async () => root.render(<TabControlCentre />));
  await flush();
};

describe('TabControlCentre', () => {
  it('shows tabs grouped by project with provider badge, title, domain, URL and the active tab; missing sessions can be restored', async () => {
    await render();
    const a = byTestId('tab-centre-group-pa')!;
    expect(a.textContent).toContain('Project A');
    expect(a.textContent).toContain('GPT');
    expect(a.textContent).toContain('Project A coordinator');
    expect(a.textContent).toContain('Active');
    expect(a.textContent).toContain('chatgpt.com');
    expect(byTestId('tab-centre-url-1')!.textContent).toBe(C('pa-coord'));
    expect(byTestId('tab-centre-tab-2')!.textContent).toContain('Paused');
    expect(byTestId('tab-centre-missing-pa-gemini')!.textContent).toContain('Restore');
    expect(byTestId('tab-centre-blocked-pa')!.textContent).toMatch(/Perplexity: Paused by the owner/);
    expect(byTestId('tab-centre-group-other')!.textContent).toContain('WEB');
    expect(byTestId('tab-centre-group-other')!.textContent).toContain('Not assigned');
    // Provider badges are local text: no image is loaded from anywhere.
    expect(host.querySelectorAll('img')).toHaveLength(0);
  });

  it('selects by provider, role and project, and individually', async () => {
    await render();
    await setValue('tab-centre-filter-provider', 'gemini');
    await click(byTestId('tab-centre-select-filter'));
    expect(checked()).toEqual(['tab-centre-check-3']);
    await setValue('tab-centre-filter-role', 'coordinator');
    await click(byTestId('tab-centre-select-filter'));
    expect(checked()).toEqual(['tab-centre-check-1']);
    await setValue('tab-centre-filter-project', 'pa');
    await click(byTestId('tab-centre-select-filter'));
    expect(checked()).toEqual(['tab-centre-check-1', 'tab-centre-check-2']);
    await click(byTestId('tab-centre-check-4'));
    expect(byTestId('tab-centre-selected-count')!.textContent).toBe('3 selected');
    await click(byTestId('tab-centre-select-all'));
    expect(checked()).toHaveLength(4);
  });

  it('per-session pause, confirmed selected-tab start, one startTask per tab, and the emergency stop route', async () => {
    await render();
    await click(byTestId('tab-centre-session-pause-2'));
    await flush();
    expect(request).toHaveBeenCalledWith({ type: 'loopTabsPauseSession', projectId: 'pa', sessionId: 'perplexity', paused: false });
    await click(byTestId('tab-centre-session-pause-1'));
    await flush();
    expect(request).toHaveBeenCalledWith({ type: 'loopTabsPauseSession', projectId: 'pa', sessionId: 'coordinator', paused: true });

    await click(byTestId('tab-centre-check-1'));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await click(byTestId('tab-centre-run-selected'));
    await flush();
    expect(request.mock.calls.some(([r]) => (r as { type: string }).type === 'loopTabsRun')).toBe(false);
    confirm.mockReturnValue(true);
    await click(byTestId('tab-centre-run-selected'));
    await flush();
    expect(request).toHaveBeenCalledWith({ type: 'loopTabsRun', action: 'start', tabIds: [1], expected: { pa: 'running' } });

    await click(byTestId('tab-centre-check-4'));
    await setValue('tab-centre-agent-task', 'Summarise this page');
    await click(byTestId('tab-centre-agent-task-start'));
    await flush();
    const tasks = request.mock.calls.map(([r]) => r as { type: string; tabId?: number }).filter((r) => r.type === 'startTask');
    expect(tasks).toEqual([
      { type: 'startTask', instruction: 'Summarise this page', tabId: 1 },
      { type: 'startTask', instruction: 'Summarise this page', tabId: 4 },
    ]);

    await click(byTestId('tab-centre-emergency-stop'));
    await flush();
    expect(request).toHaveBeenCalledWith({ type: 'loopEmergencyStop' });
    expect(byTestId('tab-centre-notice')!.textContent).toMatch(/Emergency stop: 1 loop/);
  });
});
