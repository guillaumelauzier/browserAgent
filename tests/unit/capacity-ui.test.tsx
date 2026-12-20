/**
 * Capacity UI (items 62, 63, 69), jsdom with a mocked background: the panel
 * shows "Queued — waiting for a free project slot", permits, the resource
 * sample and wave timings; the scheduling card edits the browser-action,
 * inspection and local-inference limits. Synthetic data only.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SCHEDULER_CONFIG } from '../../src/research/orchestration/scheduler';
import { SCHEDULER_CONFIG_BOUNDS } from '../../src/research/orchestration/schedulerSettings';
import type { LoopCapacityView } from '../../src/research/loop/capacity';

const request = vi.fn();
vi.mock('../../src/ui/api/client', () => ({ request: (req: unknown) => request(req), subscribe: () => () => undefined }));

const { CapacityPanel } = await import('../../src/ui/components/loop/CapacityPanel');
const { ResearchSchedulingSettings } = await import('../../src/ui/components/ResearchSchedulingSettings');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  request.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));

const queued: LoopCapacityView = {
  admission: { max: 3, active: [{ projectId: 'a', since: 1 }, { projectId: 'b', since: 1 }, { projectId: 'c', since: 1 }], queue: [{ projectId: 'd', since: 2, position: 1 }] },
  project: { state: 'queued', position: 1, text: 'Queued — waiting for a free project slot (position 1 of 1; 3 of 3 slots in use).' },
  browserActions: { actions: { limit: 4, active: 2, waiting: 0, peak: 4, granted: 9 }, inspections: { limit: 8, active: 1, waiting: 0, peak: 5, granted: 30 }, recentWaitsMs: [] },
  resources: { at: 1, reason: 'panel', tabs: { open: 30, loading: 1, discarded: 2, loopBound: 27, loopBoundDiscarded: 1 }, eventLoopLagMs: 4, notes: ['1 research tab(s) were discarded by Chrome to save memory; they reload when the loop next reads them.'] },
  metrics: { readyToSubmitted: { n: 4, p50: 800, p95: 1_500, max: 1_500, last: 900 }, admissionWait: { n: 1, p50: 65_000, p95: 65_000, max: 65_000, last: 65_000 } },
};

describe('CapacityPanel', () => {
  it('shows the queued state, slots, permits, resources and wave timings', async () => {
    request.mockResolvedValue(queued);
    await act(async () => root.render(<CapacityPanel projectId="d" refreshMs={60_000} />));
    await flush();
    expect(request).toHaveBeenCalledWith({ type: 'loopCapacity', projectId: 'd' });
    const text = host.textContent ?? '';
    expect(host.querySelector('[data-testid="loop-capacity-slot"]')?.textContent).toContain('Queued — waiting for a free project slot');
    expect(text).toContain('Project slots: 3 of 3 in use · 1 queued');
    expect(text).toContain('Browser actions (typing, Send): 2 of 4 running');
    expect(text).toContain('Tabs: 30 open (27 research, 2 discarded by Chrome)');
    expect(text).toContain('discarded by Chrome to save memory');
    expect(text).toContain('Prompt ready → submitted');
    expect(text).toContain('Waiting for a project slot');
    expect(text).toContain('65.0 s');
  });

  it('renders nothing when the background cannot answer', async () => {
    request.mockRejectedValue(new Error('not available'));
    await act(async () => root.render(<CapacityPanel projectId="d" refreshMs={60_000} />));
    await flush();
    expect(host.textContent).toBe('');
  });
});

describe('Research scheduling card: capacity limits', () => {
  it('shows and saves browser actions, inspections and local model calls', async () => {
    const view = { config: structuredClone(DEFAULT_SCHEDULER_CONFIG), defaults: structuredClone(DEFAULT_SCHEDULER_CONFIG), bounds: SCHEDULER_CONFIG_BOUNDS, isDefault: true };
    request.mockImplementation(async (r: { type: string; config?: unknown }) => (r.type === 'orchSchedulerSet' ? { ok: true, view: { ...view, config: r.config, isDefault: false } } : view));
    await act(async () => root.render(<ResearchSchedulingSettings />));
    await flush();
    const input = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    expect(input('Browser actions at once').value).toBe('4');
    expect(input('Page inspections at once').value).toBe('8');
    expect(input('Local model calls at once').value).toBe('1');
    expect(input('Projects active at once').value).toBe('3');
    const set = (el: HTMLInputElement, v: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => set(input('Browser actions at once'), '2'));
    const save = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Save scheduling')!;
    await act(async () => save.click());
    await flush();
    const sent = request.mock.calls.map(([r]) => r as { type: string; config?: Record<string, unknown> }).find((r) => r.type === 'orchSchedulerSet');
    expect(sent?.config).toMatchObject({ maxConcurrentBrowserActions: 2, maxConcurrentInspections: 8, maxLocalInference: 1, maxActiveProjects: 3 });
  });
});
