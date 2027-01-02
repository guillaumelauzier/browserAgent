/** The run panel (#370), jsdom over the real routes, project service and item runs. Synthetic projects only. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeCapability } from '../../src/background/capabilityRoutes';
import { routeProject } from '../../src/background/projectRoutes';
import type { CapabilityRequest } from '../../src/shared/types/capabilityMessages';
import type { BackgroundEvent } from '../../src/shared/types/messages';
import type { ProjectRequest } from '../../src/shared/types/projectMessages';
import { crmReview, type CrmReviewPort } from '../../src/capabilities/crmReview';
import { AgentError } from '../../src/shared/types/results';
import { world, type World } from '../capabilityFixtures';

let w: World;
let send: (e: BackgroundEvent) => void = () => undefined;
const sent: string[] = [];
const opened: string[] = [];
const activeTab = { tab: { id: 1, title: 'Alpha home' } };
vi.mock('../../src/ui/hooks/useBackground', () => ({ useBackground: () => ({ activeTab, setPage: (p: string) => void opened.push(p) }) }));
vi.mock('../../src/ui/api/client', () => ({
  request: (req: CapabilityRequest | ProjectRequest) => {
    sent.push(req.type);
    return req.type.startsWith('project') ? routeProject(req as ProjectRequest, w.service) : routeCapability(req as CapabilityRequest, w.runs);
  },
  subscribe: (on: (e: BackgroundEvent) => void) => {
    send = on;
    return () => undefined;
  },
}));
const { RunPanel } = await import('../../src/ui/components/run/RunPanel');
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
const settle = (ms = 10) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
beforeEach(async () => {
  w = await world({ emit: (run) => send({ type: 'capabilityRun', run }) });
  sent.length = 0;
  activeTab.tab.id = 1;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<RunPanel />));
  await settle();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const button = (label: string) => [...host.querySelectorAll('button')].find((x) => x.textContent === label);
const press = async (label: string) => {
  const b = button(label);
  if (!b) throw new Error(`no button "${label}" in: ${host.textContent}`);
  await act(async () => b.click());
  await settle();
};
const field = (label: string) => [...host.querySelectorAll('label')].find((l) => l.textContent!.startsWith(label))!.querySelector<HTMLInputElement>('input, select, textarea')!;
const fill = async (label: string, value: string) => {
  const el = field(label);
  const proto = Object.getPrototypeOf(el) as object;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
};
const review = () => host.querySelector('[data-testid=capability-review]');
// Page completion and report persistence emit separate updates. Flush React
// while waiting for the specific result instead of guessing a save duration.
const waitForRun = async (text: string) => {
  await vi.waitFor(async () => {
    await settle();
    expect(host.querySelector('[data-testid=capability-run]')?.textContent).toContain(text);
  }, { timeout: 2000, interval: 20 });
};

describe('RunPanel', () => {
  it('goes from a goal to a finished run without writing any settings by hand', async () => {
    w.pages['/'] = { failed: ['/app.js'] };
    await fill('Goal', 'Quick check of this site for first-time buyers and draft issues');
    await press('Fill in the form');
    expect(field('Audience').value).toBe('first-time buyers');
    expect(host.querySelector('[data-testid=goal-notes]')!.textContent).toMatch(/Issues are not drafted/);
    await press('Review the plan');
    const plan = review()!.textContent!;
    for (const part of ['Synthetic alpha: Production', 'Follows no links', 'Sent or published: nothing', 'Excluded: /admin', 'At most 3 pages', 'Alpha home']) expect(plan).toContain(part);
    expect(document.activeElement).toBe(review());
    expect(w.visits).toEqual([]);
    await press('Approve and start in the active tab');
    await waitForRun('Finished');
    expect(review()).toBeNull();
    const run = host.querySelector('[data-testid=capability-run]')!.textContent!;
    expect(run).toContain('Finished');
    expect(run).toContain('1 of 1 pages done, 0 blocked, 0 failed, 0 remaining');
    expect(run).toContain('Page files are missing');
  });

  it('audits from a goal and leads to the report; a report that was not saved says why', async () => {
    w.pages['/'] = { access: [{ outcome: 'fail', message: '"Search" has no name.' }] };
    await fill('Goal', 'Audit this site for first-time buyers and draft issues');
    await press('Fill in the form');
    expect(host.querySelector('[data-testid=goal-notes]')!.textContent).toContain('Draft them from its report on the QA page');
    await press('Review the plan');
    expect(review()!.textContent).toContain('Not covered: other window sizes');
    await press('Approve and start in the active tab');
    await waitForRun('Open the reports');
    expect(host.querySelector('[data-testid=capability-run]')!.textContent).toContain('Not met: Controls have an accessible name');
    await press('Open the reports');
    expect(opened).toEqual(['qa']);

    w.failReports = 'The storage is full.';
    await press('Review the plan');
    await press('Approve and start in the active tab');
    await waitForRun('No report was saved.');
    const run = host.querySelector('[data-testid=capability-run]')!;
    expect(run.querySelector('[role=alert]')!.textContent).toBe('No report was saved. The storage is full.');
    expect(run.textContent).not.toContain('Open the reports');
  });

  it('maps a site: its own fields, critical routes, and what was not opened and why', async () => {
    w.pages['/'] = { links: ['/pricing', '/gone', '/logout'] };
    w.pages['/gone'] = { status: 404 };
    await fill('Goal', 'Find all pages of this site');
    await press('Fill in the form');
    expect(host.textContent).not.toContain('Seconds per page');
    await fill('Pages to open, at most', '3');
    await fill('Critical routes', '/pricing\n/nowhere/*');
    await press('Review the plan');
    expect(review()!.textContent).toContain('Critical routes first: /pricing, /nowhere/*.');
    await press('Approve and start in the active tab');
    await waitForRun('Finished');
    const map = host.querySelector('[data-testid=site-map]')!;
    for (const part of ['2 opened, 1 left out, 1 not reachable', '/pricing: opened', '/nowhere/*: not found', 'The server answered with status 404.', 'Linked from https://alpha.example.test/ ("/gone")', '1 left out: ']) expect(map.textContent).toContain(part);
    // Addresses from the site are text, never links.
    expect(map.querySelector('a')).toBeNull();
    expect(host.textContent).not.toContain('of 1 pages done');
  });

  it('runs in background tabs when the owner chooses it, and remembers the choice', async () => {
    const box = () => field('Check several pages at once');
    expect(box().checked).toBe(false);
    await act(async () => box().click());
    await press('Review the plan');
    expect(review()!.textContent).toContain('Runs in background tabs of its own.');
    expect(review()!.textContent).not.toContain('Alpha home');
    await press('Approve and start in background tabs');
    await waitForRun('Finished');
    expect(w.bg.opened).toHaveLength(1);
    expect(w.bg.closed).toEqual(w.bg.opened);
    expect(box().checked).toBe(true);
    // The other way takes a new review.
    await press('Review the plan');
    await act(async () => box().click());
    expect(review()).toBeNull();
  });

  it('offers pictures for the full audit only, never together with background tabs, and puts them in the plan', async () => {
    const box = (label: string) => field(label);
    expect(host.textContent).not.toContain('Take a picture');
    await fill('Kind of run', 'ux_audit');
    expect(host.textContent).not.toContain('Version of the site');
    await act(async () => box('Check several pages at once').click());
    await act(async () => box('Take a picture of each page').click());
    expect(box('Check several pages at once').checked).toBe(false);
    await fill('Version of the site', 'spring');
    await fill('Areas to paint black', '#customer\n\n .total ');
    await press('Review the plan');
    expect(review()!.textContent).toMatch(/as version “spring”.*#customer, \.total/);
    await act(async () => box('Check several pages at once').click());
    expect(box('Take a picture of each page').checked).toBe(false);
    expect(review()).toBeNull();
    await act(async () => box('Take a picture of each page').click());
    await fill('Kind of run', 'site_map');
    expect(host.textContent).not.toContain('Take a picture');
    expect(host.textContent).not.toContain('Check several pages at once');
    await press('Review the plan');
    expect(review()!.textContent).not.toContain('Takes one picture');
    expect(w.shots()).toBe(0);
  });

  it('offers no start for a kind of run that is not available', async () => {
    await fill('Kind of run', 'crm_review');
    expect(host.textContent).toContain('CRM review: Not available in this version.');
    expect(button('Review the plan')!.disabled).toBe(true);
    expect(host.textContent).not.toContain('Pages to check');
  });

  it('prepares a CRM review without a tab, shows its numbers and leads to the CRM panel', async () => {
    const view = { selectionKey: 'sheet-1', config: { sheet: { sheetTitle: 'Contacts' } }, queue: [{}, {}], counts: { pending: 2 }, jobs: [] };
    let fail = false;
    const port = {
      view: async () => view,
      importQueue: async () => {
        if (fail) throw new AgentError('INVALID_STATE', 'Map a profile or CRM ID column.', false);
        return { view, added: 1, kept: 1, issues: [] };
      },
      preview: async () => ({ sheetKey: 'sheet-1', plans: [], issues: [], appends: [] }),
    } as unknown as CrmReviewPort;
    w = await world({ emit: (run) => send({ type: 'capabilityRun', run }) }, [crmReview(() => port)]);
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<RunPanel />));
    await settle();
    activeTab.tab.id = undefined as unknown as number;
    await fill('Kind of run', 'crm_review');
    for (const label of ['Seconds per page', 'Pages to check', 'Test role', 'Audience']) expect(host.textContent).not.toContain(label);
    await press('Review the plan');
    const plan = review()!.textContent!;
    for (const part of ['Works on: worksheet “Contacts”', 'Approves nothing', 'Sent or published: nothing']) expect(plan).toContain(part);
    for (const part of ['active tab', 'Start pages']) expect(plan).not.toContain(part);
    await press('Approve and start');
    await waitForRun('Finished');
    const run = () => host.querySelector('[data-testid=capability-run]')!.textContent!;
    expect(run()).toContain('Nothing was approved or written');
    expect(run()).toContain('Contacts in the queue: 2');
    for (const part of ['pages done', 'No problems found', 'Pages (']) expect(run()).not.toContain(part);
    opened.length = 0;
    await press('Open the CRM review');
    expect(opened).toEqual(['crm']);

    fail = true;
    await press('Review it again');
    await press('Approve and start');
    await waitForRun('Nothing was prepared. Map a profile or CRM ID column.');
    expect(host.querySelector('[data-testid=capability-run]')!.textContent).not.toContain('Open the CRM review');
  });

  it('takes the plan away after any change, and after another project is chosen', async () => {
    await press('Review the plan');
    expect(review()).not.toBeNull();
    await fill('Seconds per page', '5');
    expect(review()).toBeNull();
    await press('Review the plan');
    await fill('Project for this run', w.ids.beta);
    expect(review()).toBeNull();
    await press('Review the plan');
    // The active tab still shows alpha.
    await press('Approve and start in the active tab');
    expect(host.querySelector('[role=alert]')!.textContent).toMatch(/another project/);
    expect(w.visits).toEqual([]);
  });

  it('times pictures only when a limit is entered, and not in background tabs', async () => {
    await press('Review the plan');
    expect(review()!.textContent).not.toContain('picture takes');
    await fill('A picture may take, in seconds', '1.5');
    await press('Review the plan');
    expect(review()!.textContent).toContain('Allowed: 1.5 s');
    await act(async () => (host.querySelector('input[type=checkbox]') as HTMLInputElement).click());
    expect(host.textContent).not.toContain('A picture may take');
    await press('Review the plan');
    expect(review()!.textContent).not.toContain('Allowed: 1.5 s');
  });

  it('starts once on a double click and shows the last setup again', async () => {
    await fill('Pages to check', w.site('alpha', '/shop'));
    await press('Review the plan');
    const b = button('Approve and start in the active tab')!;
    await act(async () => {
      b.click();
      b.click();
    });
    await waitForRun('Finished');
    expect(w.visits).toHaveLength(1);
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<RunPanel />));
    await settle();
    expect(field('Pages to check').value).toBe(w.site('alpha', '/shop'));
  });

  it('pauses, resumes and offers the unfinished pages again after a stop', async () => {
    let open!: () => void;
    w.pages['/b'] = { gate: new Promise<void>((r) => (open = r)) };
    await fill('Pages to check', [w.site('alpha', '/a'), w.site('alpha', '/b')].join('\n'));
    await press('Review the plan');
    await press('Approve and start in the active tab');
    await waitForRun('1 of 2 pages done');
    expect(host.querySelector('[role=progressbar]')!.getAttribute('aria-valuenow')).toBe('1');
    await press('Pause');
    await waitForRun('Paused');
    expect(button('Resume')).toBeDefined();
    await press('Resume');
    await waitForRun('Running');
    await press('Stop run');
    await waitForRun('1 not checked');
    expect(host.textContent).toContain('1 not checked');
    await act(async () => open());
    await press('Review unfinished pages again');
    await vi.waitFor(async () => {
      await settle();
      expect(review()?.textContent).toContain(`Start pages: ${w.site('alpha', '/b')}`);
    }, { timeout: 2000, interval: 20 });
    expect(review()!.textContent).not.toContain(`${w.site('alpha', '/a')},`);
  });
});
