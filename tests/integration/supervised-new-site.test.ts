/**
 * Supervised mode asks once before the model opens a site the task has not
 * been on (owner decision 2026-12-20, "Ask for new sites"), through the real
 * ExecutionOrchestrator and BrowserController (policy → approval card →
 * revalidation → audit) with a scripted model and a fake browser. The rule is
 * the task navigation scope of #46 audit PI-1 (navigationScope.ts).
 *
 * Synthetic addresses only; nothing is opened or fetched. Mock evidence, not
 * a live test.
 */
import { describe, expect, it } from 'vitest';
import { runTask, syntheticSite, type CallView, type SitePage, type Wire } from '../perf/inferenceHarness';

const SHOP = 'https://shop.example.test';
const PARTNER = 'https://partner.example.org';

const page = (url: string, title: string): SitePage => ({ url, title, elements: [], text: `${title}. Synthetic text.`, headings: [title], links: [] });

function site() {
  const pages = {
    [`${SHOP}/start`]: page(`${SHOP}/start`, 'Synthetic Shop'),
    [`${SHOP}/help`]: page(`${SHOP}/help`, 'Synthetic Shop Help'),
    [`${PARTNER}/policy`]: page(`${PARTNER}/policy`, 'Synthetic Partner Policy'),
  };
  return syntheticSite(pages, `${SHOP}/start`);
}

/** The model plans one step and proposes `targets` in turn, then gives up once something was refused or rejected. */
function model(targets: string[], step = 'Open the partner site and read its shipping policy') {
  let i = 0;
  return (c: CallView): Wire => {
    if (c.purpose === 'interpret') return { name: 'submit_task', args: { goal: 'Find the shipping policy', inputs: {}, constraints: [], success_criteria: [] } };
    if (c.purpose === 'plan') return { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: step }] } };
    if (c.purpose === 'decide') {
      if (/rejected|REFUSED/i.test(c.user) && i >= targets.length) return { name: 'give_up', args: { reason: 'The navigation was not allowed.' } };
      if (i < targets.length) return { name: 'navigate', args: { url: targets[i++]! } };
      return { name: 'step_done', args: { evidence: 'The tab is at the synthetic policy page.' } };
    }
    if (c.purpose === 'condition') return { name: 'evaluate_condition', args: { result: true, reason: 'synthetic' } };
    return 'Synthetic summary.';
  };
}

const navigations = (s: ReturnType<typeof site>) => s.ops.filter((o) => o.type === 'navigate').length;

describe('supervised mode: a model-proposed navigation to a new site', () => {
  it('asks once through the approval card; approved, the tab navigates and the step completes', async () => {
    const s = site();
    const r = await runTask({ instruction: 'Find the shipping policy of our delivery partner', site: s, decide: model([`${PARTNER}/policy`]), approve: true });
    const asked = r.approvalRequests.filter((a) => (a.action as { type?: string }).type === 'navigate');
    expect(asked).toHaveLength(1);
    expect(asked[0]!.reasons.join(' ')).toMatch(/partner\.example\.org, a site this task has not visited/);
    expect(s.current().url).toBe(`${PARTNER}/policy`);
    expect(r.actions.filter((a) => a.type === 'navigate')).toEqual([{ type: 'navigate', ok: true }]);
    expect(r.audit.find((e) => e.actionType === 'navigate')).toMatchObject({ outcome: 'success', risk: 'sensitive' });
    expect(r.task.completed).toContain('s1');
    expect(r.task.knownHosts).toEqual(expect.arrayContaining(['shop.example.test', 'partner.example.org']));
  });

  it('rejected: nothing navigates and the step is not marked done', async () => {
    const s = site();
    const r = await runTask({ instruction: 'Find the shipping policy of our delivery partner', site: s, decide: model([`${PARTNER}/policy`]), approve: false });
    expect(r.approvalRequests.filter((a) => (a.action as { type?: string }).type === 'navigate')).toHaveLength(1);
    expect(r.actions.filter((a) => a.type === 'navigate')).toEqual([{ type: 'navigate', ok: false, code: 'APPROVAL_REJECTED' }]);
    expect(s.current().url).toBe(`${SHOP}/start`);
    expect(r.task.completed).not.toContain('s1');
    expect(r.task.status).not.toBe('completed');
    expect(r.audit.find((e) => e.actionType === 'navigate')).toMatchObject({ outcome: 'rejected' });
  });

  it('same-site navigation (www or not) is not asked', async () => {
    const s = site();
    const r = await runTask({ instruction: 'Find the shipping policy in the help pages', site: s, decide: model([`https://www.shop.example.test/help`]), approve: false });
    expect(r.approvalRequests.filter((a) => (a.action as { type?: string }).type === 'navigate')).toHaveLength(0);
    expect(r.actions.filter((a) => a.type === 'navigate')).toEqual([{ type: 'navigate', ok: true }]);
  });

  it('an address the owner typed in the instruction (and approved with the plan) is not asked again', async () => {
    const s = site();
    const r = await runTask({ instruction: `Find the shipping policy on ${PARTNER}/policy`, site: s, decide: model([`${PARTNER}/policy`], 'Open the policy on the partner site'), approve: false, nativeRoutes: false });
    expect(r.approvalRequests.filter((a) => (a.action as { type?: string }).type === 'navigate')).toHaveLength(0);
    expect(s.current().url).toBe(`${PARTNER}/policy`);
  });

  it('the native route "Open https://…" (typed by the owner, plan approved) is not asked twice', async () => {
    const s = site();
    const r = await runTask({ instruction: `Open ${PARTNER}/policy`, site: s, decide: model([`${PARTNER}/policy`]), approve: false });
    expect(r.approvalRequests.filter((a) => (a.action as { type?: string }).type === 'navigate')).toHaveLength(0);
    expect(s.current().url).toBe(`${PARTNER}/policy`);
    expect(r.task.completed).toContain('s1');
  });

  it('a blocked domain is refused, never asked', async () => {
    const s = site();
    const r = await runTask({ instruction: 'Find the shipping policy of our delivery partner', site: s, decide: model([`${PARTNER}/policy`]), approve: true, settings: (st) => (st.domainPolicy.block = ['partner.example.org']) });
    expect(r.approvalRequests.filter((a) => (a.action as { type?: string }).type === 'navigate')).toHaveLength(0);
    expect(r.actions.filter((a) => a.type === 'navigate').every((a) => !a.ok && a.code === 'POLICY_BLOCKED')).toBe(true);
    expect(navigations(s)).toBeGreaterThan(0); // attempted (recorded by the harness), refused before the tab was touched
    expect(s.current().url).toBe(`${SHOP}/start`);
  });

  it('LinkedIn stays manual-only: refused, never asked', async () => {
    const s = site();
    const r = await runTask({ instruction: 'Find the partner profile', site: s, decide: model(['https://www.linkedin.com/in/synthetic-example']), approve: true });
    expect(r.approvalRequests.filter((a) => (a.action as { type?: string }).type === 'navigate')).toHaveLength(0);
    expect(r.actions.filter((a) => a.type === 'navigate').every((a) => !a.ok && a.code === 'POLICY_BLOCKED')).toBe(true);
    expect(s.current().url).toBe(`${SHOP}/start`);
  });

  it('once approved, the site is known: a second navigation there is not asked again', async () => {
    const s = site();
    const r = await runTask({ instruction: 'Find the shipping policy of our delivery partner', site: s, decide: model([`${PARTNER}/policy`, `${SHOP}/help`, `https://www.partner.example.org/policy`], 'Open the partner site, then the shop help, then the partner site again'), approve: true });
    expect(r.approvalRequests.filter((a) => (a.action as { type?: string }).type === 'navigate')).toHaveLength(1);
    expect(r.actions.filter((a) => a.type === 'navigate')).toEqual([{ type: 'navigate', ok: true }, { type: 'navigate', ok: true }, { type: 'navigate', ok: true }]);
  });

  it('assisted mode is unchanged: every navigation is asked, same site included', async () => {
    const s = site();
    const r = await runTask({ instruction: 'Find the shipping policy in the help pages', site: s, decide: model([`${SHOP}/help`], 'Open the help page'), approve: true, settings: (st) => (st.executionMode = 'assisted') });
    expect(r.approvalRequests.filter((a) => (a.action as { type?: string }).type === 'navigate')).toHaveLength(1);
    expect(s.current().url).toBe(`${SHOP}/help`);
  });
});
