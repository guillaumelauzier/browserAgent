/**
 * #279 Post-navigation document synchronisation. Owner live test: "Click the Contact link and report the resulting
 * webpage title" reached contact.html, but the result reported the start page's title and address. Here the
 * browser is a fake with the race the owner hit:
 *   - after the click, the tab record keeps the old address and title (status "complete") until the browser
 *     starts loading;
 *   - the old document still answers page reads until the new one commits.
 * Synthetic pages only.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot, TabInfo } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { Model } from '../agent/interactionFixture';
import { el, ok } from '../agent/helpers';

const HOME = { url: 'https://acme.example.test/index.html', title: 'Fixture: Acme Corp' };
const CONTACT = { url: 'https://acme.example.test/contact.html', title: 'Fixture: Contact' };

interface Timing {
  /** Tab reads after the click that still show the old page as loaded (the browser has not started the navigation). */
  stale: number;
  /** Tab reads that show the navigation loading (the old document still answers page reads meanwhile). */
  loading: number;
  /** The browser layer reports its own duration and approval wait, as the real controller does. */
  timed?: { durationMs: number; approvalWaitMs: number };
  /** The click changes the page without navigating. */
  noNavigation?: boolean;
  /** The browser never starts the navigation the page announced (cancelled, a download). */
  cancelled?: boolean;
}

function browser(t: Timing) {
  let doc = HOME;
  let pending: { stale: number; loading: number } | undefined;
  let clock = 0;
  const actions: BrowserAction[] = [];
  const tabReads: string[] = [];
  const tab = (id: number): TabInfo => {
    if (pending && !t.cancelled) {
      if (pending.stale > 0) pending.stale--;
      else if (pending.loading > 0) {
        pending.loading--;
        tabReads.push('loading');
        return { id, windowId: 1, url: doc.url, title: doc.title, active: true, status: 'loading', agentControlled: false };
      } else {
        doc = CONTACT;
        pending = undefined;
      }
    }
    tabReads.push(doc.url);
    return { id, windowId: 1, url: doc.url, title: doc.title, active: true, status: 'complete', agentControlled: false };
  };
  const execute = async (a: BrowserAction): Promise<ActionResult> => {
    actions.push(a);
    switch (a.type) {
      case 'snapshot': {
        const elements = doc === HOME ? [el({ ref: 'e1', role: 'link', name: 'Contact', tag: 'a' })] : [el({ ref: 'e9', role: 'heading', name: 'Contact us', tag: 'h1' })];
        return ok(a, 'not_applicable', { url: doc.url, title: doc.title, documentId: doc === HOME ? 'd-home' : 'd-contact', elements, truncated: false } as unknown as PageSnapshot);
      }
      case 'click':
        if (t.noNavigation) return { ...ok(a), ...t.timed };
        pending = { stale: t.stale, loading: t.loading };
        return { ...ok(a), ...t.timed, verification: { status: 'verified', evidence: ['page started navigating'] } };
      case 'inspectPage':
        // Whatever document is loaded answers: the old one until the new one has committed.
        return ok(a, 'not_applicable', { url: doc.url, title: doc.title });
      default:
        return ok(a);
    }
  };
  return { execute, tab, actions, tabReads, now: () => clock, sleep: async (ms: number) => void (clock += ms) };
}

function setup(model: Model, t: Timing, now?: () => number) {
  const b = browser(t);
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: b.execute,
    getProvider: async () => model,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' }),
    getTab: async (id) => b.tab(id),
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: b.sleep,
    now: now ?? b.now,
    nativeRoutes: true,
  });
  const run = async (instruction: string): Promise<TaskRecord> => {
    const t0 = await orch.start({ instruction, tabId: 1 });
    await orch.idle(t0.id);
    return orch.get(t0.id);
  };
  return { run, b };
}

const OWNER = 'Click the Contact link and report the resulting webpage title.';
const text = (t: TaskRecord) => `${t.summary ?? ''}\n${t.log.map((e) => e.text).join('\n')}`;

describe('#279: a read after a click-started navigation reports the new page', () => {
  it('owner wording: planned and run without the model; the title is the Contact page\'s, read after it loaded', async () => {
    const model = new Model();
    const { run, b } = setup(model, { stale: 3, loading: 5 });
    const t = await run(OWNER);
    expect(t.status).toBe('completed');
    expect(model.calls).toBe(0);
    expect(t.fastPath).toMatchObject({ intent: 'interaction', needsModel: false });
    expect(t.plan?.steps.map((s) => s.description)).toEqual(['Click the "Contact" link once', 'Report the resulting webpage title']);
    expect(t.summary).toContain('Page title: "Fixture: Contact"');
    expect(text(t)).not.toContain('Fixture: Acme Corp');
    expect(t.variables.page_title).toBe('Fixture: Contact');
    expect(t.variables.page_url).toBe(CONTACT.url);
    expect(t.navigation).toMatchObject({ tabId: 1, from: HOME.url, url: CONTACT.url, title: CONTACT.title, state: 'settled' });
    expect(t.currentUrl).toBe(CONTACT.url);
    // The settle saw the stale record, then the load, then the new page.
    expect(b.tabReads).toContain('loading');
    expect(t.log.some((e) => /VERIFIED: The new page loaded: "Fixture: Contact"/.test(e.text))).toBe(true);
  });

  it('model-planned steps ("Report the resulting webpage title") wait for the new page too, and the answer needs no summary call', async () => {
    const model = new Model([
      { id: 's1', kind: 'subgoal', description: 'Click the Contact link' },
      { id: 's2', kind: 'subgoal', description: 'Report the resulting webpage title' },
    ]);
    const { run } = setup(model, { stale: 2, loading: 3 });
    const t = await run('Follow the Contact link, then report the resulting webpage title.');
    expect(t.status).toBe('completed');
    expect(t.summary).toContain('Fixture: Contact');
    expect(text(t)).not.toContain('Fixture: Acme Corp');
    // Interpretation and planning only: the click, the read and the answer are code.
    expect(model.calls).toBe(2);
  });

  it('a delayed load (the browser starts loading late, then loads slowly) is waited for', async () => {
    const { run } = setup(new Model(), { stale: 10, loading: 60 });
    const t = await run(OWNER);
    expect(t.status).toBe('completed');
    expect(t.summary).toContain('Fixture: Contact');
    expect(text(t)).not.toContain('Fixture: Acme Corp');
  });

  it('the wait for the new page counts once as browser time, without the approval wait', async () => {
    // 3 stale and 5 loading tab reads, 100 ms apart.
    const plain = await setup(new Model(), { stale: 3, loading: 5 }).run(OWNER);
    const waited = plain.metrics!.stages!.browserMs;
    expect(waited).toBe(800);
    const timed = await setup(new Model(), { stale: 3, loading: 5, timed: { durationMs: 250, approvalWaitMs: 200 } }).run(OWNER);
    expect(timed.metrics!.stages!.browserMs).toBe(waited + 50);
    expect(timed.metrics!.actionApprovalMs).toBe(200);
  });

  it('counts the snapshot and click, with no navigation wait for a click that does not navigate', async () => {
    // Every clock read is 1 ms later: one snapshot observation costs 1 ms.
    // Time measured around the check for navigation would incorrectly add another interval.
    let tick = 0;
    const { run, b } = setup(new Model(), { stale: 0, loading: 0, noNavigation: true, timed: { durationMs: 250, approvalWaitMs: 200 } }, () => ++tick);
    const t = await run(OWNER);
    expect(t.status).toBe('completed');
    expect(b.actions.filter((a) => a.type === 'snapshot')).toHaveLength(1);
    expect(t.metrics!.stages!.browserMs).toBe(50 + 1);
    expect(t.metrics!.actionApprovalMs).toBe(200);
  });

  it('a navigation that never finishes is not reported as the new page: the click is unverified and the owner is asked', async () => {
    const { run } = setup(new Model(), { stale: 0, loading: 100_000 });
    const t = await run(OWNER);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending?.kind === 'question' ? t.pending.question : '').toMatch(/had not finished loading/);
    expect(text(t)).not.toContain('Page title: "Fixture: Acme Corp"');
    expect(t.variables.page_title).toBeUndefined();
    expect(t.navigation?.state).toBe('pending');
    expect(t.log.some((e) => /NOT VERIFIED: the new page had not finished loading/.test(e.text))).toBe(true);
  });

  it('a navigation the browser never starts (cancelled) leaves the same page, which is then read as it is', async () => {
    const { run } = setup(new Model(), { stale: 0, loading: 0, cancelled: true });
    const t = await run(OWNER);
    expect(t.status).toBe('completed');
    expect(t.summary).toContain('Fixture: Acme Corp');
    expect(t.navigation).toBeUndefined();
  });
});
