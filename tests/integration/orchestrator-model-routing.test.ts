/**
 * PERF-04 (#174): model routing through the real orchestrator, provider client and BrowserController (synthetic
 * site, scripted model). Routing changes the model name per request only: the same prompts, calls, approvals and
 * dispatch checks as the single configured model, with the route in each call record.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { QUALIFICATION_TASKS, QWEN3_LADDER, qualificationFrom, resetUnavailableModels, type QualificationTaskId } from '../../src/agent/providers/routing';
import { element, runTask, syntheticSite, type CallView, type Wire } from '../perf/inferenceHarness';

const ORIGIN = 'https://routing.example.test';
const RECORD = qualificationFrom('live', '2026-12-19', QWEN3_LADDER.flatMap((model) => (Object.keys(QUALIFICATION_TASKS) as QualificationTaskId[]).map((task) => ({ model, task, passed: true }))));

function formSite() {
  const form = {
    url: `${ORIGIN}/contact`,
    title: 'Synthetic Contact Form',
    text: 'Synthetic Contact Form.',
    headings: ['Synthetic Contact Form'],
    links: [],
    elements: [element({ ref: 'e1', role: 'textbox', tag: 'input', type: 'text', name: 'Name', editable: true }), element({ ref: 'e2', role: 'button', tag: 'button', type: 'submit', name: 'Submit' })],
  };
  const thanks = { url: `${ORIGIN}/thanks`, title: 'Synthetic Thanks', text: 'Thanks.', headings: ['Thanks'], links: [], elements: [] };
  return syntheticSite({ [form.url]: form, [thanks.url]: thanks }, form.url, { onSubmit: { [form.url]: thanks.url } });
}

const model = (c: CallView): Wire => {
  if (c.purpose === 'interpret') return { name: 'submit_task', args: { goal: 'Type the name and submit', inputs: {}, constraints: [], success_criteria: ['Thanks shown'] } };
  if (c.purpose === 'plan') return { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Type "Synthetic Person" into Name, then click Submit' }] } };
  if (c.purpose === 'summary' || c.purpose === 'answer') return 'Done.';
  if (c.user.includes(`URL: ${ORIGIN}/thanks\n`)) return { name: 'step_done', args: { evidence: 'Thanks shown.' } };
  if (!/"Name"[^\n]*value=/.test(c.user)) return { name: 'type_text', args: { ref: 'e1', text: 'Synthetic Person' } };
  return { name: 'click', args: { ref: 'e2' } };
};
const INSTRUCTION = 'On this page, type "Synthetic Person" into Name, then click Submit.';

afterEach(() => resetUnavailableModels());

describe('orchestrator with model routing (PERF-04)', () => {
  it('routing off: every call on the configured model, no route fields', async () => {
    const r = await runTask({ instruction: INSTRUCTION, site: formSite(), decide: model, nativeRoutes: false, routing: { settings: { enabled: false, profile: 'balanced', qualification: RECORD } } });
    expect(r.task.status).toBe('completed');
    expect(r.calls.every((c) => c.model === 'qwen3:8b')).toBe(true);
    expect(r.task.metrics!.recent.every((x) => x.model === 'qwen3:8b' && x.routeRationale === 'routing off: configured model')).toBe(true);
    expect(r.task.metrics!.routing?.kind).toBe('configured');
  });

  for (const approve of [true, false]) {
    it(`Balanced routing: decisions on qwen3:4b, the same prompts, calls and approvals (${approve ? 'approved' : 'rejected'})`, async () => {
      const single = await runTask({ instruction: INSTRUCTION, site: formSite(), decide: model, nativeRoutes: false, approve });
      const site = formSite();
      const r = await runTask({ instruction: INSTRUCTION, site, decide: model, nativeRoutes: false, approve, routing: { settings: { enabled: true, profile: 'balanced', qualification: RECORD } } });
      expect(r.task.status).toBe(single.task.status);
      expect(r.calls.map((c) => c.canonical)).toEqual(single.calls.map((c) => c.canonical));
      expect(r.approvalRequests.map((a) => a.summary)).toEqual(single.approvalRequests.map((a) => a.summary));
      expect(r.approvalsAsked).toBeGreaterThan(0);
      expect(r.calls.filter((c) => c.purpose === 'decide').every((c) => c.model === 'qwen3:4b')).toBe(true);
      const decide = r.task.metrics!.recent.filter((x) => x.phase === 'inference');
      expect(decide.every((x) => x.role === 'browser_decision' && x.model === 'qwen3:4b')).toBe(true);
      expect(r.task.metrics!.routing).toEqual({ kind: 'router', model: expect.any(String), rationale: 'model router: role models qualified by BrowserAgent tests (PERF-04)' });
      if (!approve) expect(site.current().url).toBe(`${ORIGIN}/contact`);
    });
  }
});
