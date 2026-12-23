// @vitest-environment jsdom
/**
 * #346: the deterministic engine's reads share one checked observation. Real orchestrator, BrowserController, policy,
 * approvals and content-side PageController on the synthetic form page; only the model (a call counter) and the Chrome
 * tab APIs are fakes. Scans are counted by the content side, independently of what the engine reports.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { PageSnapshot } from '../../src/shared/types/results';
import { MemoryWorkflowDefinitionRepository } from '../../src/workflows/WorkflowDefinitionRepository';
import { MemoryWorkflowRunRepository } from '../../src/workflows/WorkflowRunRepository';
import { WorkflowRunner } from '../../src/workflows/WorkflowRunner';
import type { WorkflowDefinition, WorkflowRun, WorkflowStep } from '../../src/workflows/types';
import { checkedOf, loadFormPage, makeFormEnv, submits, valueOf, type FormEnvOptions } from '../agent/formFixture';

const $ = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;
beforeEach(() => loadFormPage());

const CHECKS = 'Verify that the Updates checkbox is checked. Verify that the News checkbox is unchecked. Verify that the Beta features checkbox is checked. Verify that there are exactly 1 Add row buttons.';

async function go(instruction: string, o: FormEnvOptions = {}) {
  const reads: { reused: boolean }[] = [];
  const e = makeFormEnv({
    ...o,
    intercept: async (a, exec) => {
      const r = o.intercept ? await o.intercept(a, exec) : await exec();
      if (a.type === 'snapshot') reads.push({ reused: (r.result as PageSnapshot | undefined)?.reused === true });
      return r;
    },
  });
  const r = await e.run(instruction);
  return { ...r, e, reads, scans: e.content.pc.inspector.scans };
}

describe('one observation for compatible reads', () => {
  it('several checks: at least half the scans, the same verdicts, no model call', async () => {
    const before = await go(`Type "Ann" into the City field. ${CHECKS}`, { pageObservation: false });
    loadFormPage();
    const after = await go(`Type "Ann" into the City field. ${CHECKS}`);
    for (const r of [before, after]) {
      expect(r.task.status, r.task.error).toBe('completed');
      expect(r.e.model.calls).toBe(0);
    }
    expect(after.task.postconditions).toEqual(before.task.postconditions);
    expect(after.task.postconditions!.every((p) => p.status === 'met')).toBe(true);
    expect(after.scans).toBeLessThanOrEqual(before.scans / 2);
  });

  it('the completion gate judges the final state on a new scan, whatever is held', async () => {
    const asked: boolean[] = [];
    const { task, reads, scans } = await go(`Type "Ann" into the City field. ${CHECKS}`, {
      hooks: { before: (b) => { if (b.type === 'snapshot') asked.push(!!b.options.reuse); } },
    });
    expect(task.status).toBe('completed');
    // One read for all of the final checks, and it may not be answered from what is held.
    expect(asked.lastIndexOf(true)).toBe(asked.length - 2);
    expect(reads.some((r) => r.reused)).toBe(true);
    expect(scans).toBe(reads.filter((r) => !r.reused).length);
  });

  it('a page script that undoes a checked state between two reads is seen (no mutation record for it)', async () => {
    let n = 0;
    const { task } = await go('Check the News checkbox. Verify that the Updates checkbox is checked.', {
      hooks: { before: (b) => { if (b.type === 'snapshot' && ++n === 3) $('updates').checked = false; } },
    });
    expect(checkedOf('news')).toBe(true);
    expect(task.status).not.toBe('completed');
  });

  it('final checks after one that had to wait are judged on the page as it is then', async () => {
    let gate = false;
    const { task } = await go('Click the Add row button exactly once. Verify that there are exactly 1 Remove row buttons. Verify that the Updates checkbox is checked.', {
      hooks: {
        before: (b) => {
          if (b.type !== 'snapshot' || b.options.reuse || gate) return;
          gate = true;
          const row = $('row-list').firstElementChild!;
          row.remove();
          setTimeout(() => { $('updates').checked = false; $('row-list').append(row); }, 60);
        },
      },
    });
    expect(gate).toBe(true);
    expect(task.status).not.toBe('completed');
    expect(task.postconditions!.map((p) => p.status)).toEqual(['met', 'not_met']);
  });

  it('every write is read back on a new scan, and a rejected value is never reported done', async () => {
    const { task, e } = await go('Type "X1" into the Reference field. Verify that the Updates checkbox is checked.');
    expect(valueOf('reference')).toBe('');
    expect(task.status).not.toBe('completed');
    expect(e.performed.filter((p) => p.startsWith('type'))).toHaveLength(1);
  });

  it('a control replaced after an observation is acted on as it is now, once', async () => {
    let done = false;
    const { task, e } = await go('Type "Synthetic Co" into the Company field', {
      hooks: { before: (b) => { if (b.type === 'resolve' && !done) { done = true; (window as unknown as { rerenderCompany(): void }).rerenderCompany(); } } },
    });
    expect(task.status, task.error).toBe('completed');
    expect(valueOf('company')).toBe('Synthetic Co');
    expect(e.performed.filter((p) => p === 'type:ok')).toHaveLength(1);
  });

  it('two controls with the name asked for are never chosen between, on a reused read either', async () => {
    const { e } = await go('Verify that the Updates checkbox is checked. Type "a@example.test" into the Email field');
    expect(valueOf('billing-email') + valueOf('shipping-email')).toBe('');
    expect(e.performed.filter((p) => p.startsWith('type'))).toHaveLength(0);
  });

  it('approval checks keep reading the live page: a control that changed while the owner decided is not acted on', async () => {
    const e = makeFormEnv({ mode: 'assisted', approve: () => { $('news').closest('label')!.lastChild!.nodeValue = ' Delete account'; return true; } });
    await e.run('Check the News checkbox');
    expect(e.asked.length).toBeGreaterThan(0);
    expect(checkedOf('news')).toBe(false);
    expect(e.performed).toContain('check:APPROVAL_STALE');
  });

  it('is only for the reads of one task: a model’s action or another task never gets a held page', async () => {
    const e = makeFormEnv({ mode: 'autonomous' });
    const seen: unknown[] = [];
    const request = e.content.request.bind(e.content);
    e.content.request = ((tab: number, body: { type: string; options?: { reuse?: { scope: string } } }) => {
      if (body.type === 'snapshot') seen.push(body.options?.reuse?.scope);
      return request(tab, body as never);
    }) as typeof e.content.request;
    const a = await e.run('Check the News checkbox');
    const b = await e.run('Uncheck the News checkbox');
    const scopes = new Set(seen.filter(Boolean));
    expect(scopes).toEqual(new Set([a.task.id, b.task.id]));
  });
});

describe('waits end when the result is there', () => {
  const late = 'Click the Add row button exactly once. Verify that one Remove row button appears.';
  const delayRow = (ms: number) => {
    const list = $('row-list');
    const real = list.appendChild.bind(list);
    list.appendChild = ((n: Node) => (setTimeout(() => real(n), ms), n)) as typeof list.appendChild;
  };
  const span = (t: { log: { at: number; text: string }[] }) => t.log.find((l) => l.text.startsWith('VERIFIED: ') && l.text.includes('Remove row'))!.at - t.log.find((l) => l.text.startsWith('Click ') || l.text.startsWith('Clicking'))!.at;

  it('a row that appears late is found well before the time is over, without a second click', async () => {
    delayRow(130);
    const { task, e } = await go(late);
    expect(task.status, task.error).toBe('completed');
    expect(span(task)).toBeLessThan(400);
    expect(e.performed.filter((p) => p.startsWith('click'))).toHaveLength(1);
  });

  it('a row that never appears ends in bounded time, not completed and not clicked again', async () => {
    delayRow(60_000);
    const t0 = performance.now();
    const { task, e, scans } = await go(late);
    expect(performance.now() - t0).toBeLessThan(5_000);
    expect(task.status).not.toBe('completed');
    expect(e.performed.filter((p) => p.startsWith('click'))).toHaveLength(1);
    // An unchanged page is not scanned again on each try.
    expect(scans).toBeLessThanOrEqual(6);
  });
});

describe('values are kept exactly', () => {
  it.each([
    ['Unicode', 'Zoë\u00a0— 日本語 🙂 e\u0301.'],
    ['several lines', 'Line one 🙂\n\n  indented\tline  two'],
    ['longer than the short read', `Zoë ${'x'.repeat(150)} 🙂 end`],
  ])('types and verifies %s as written, with no model call', async (_n, text) => {
    const { task, e } = await go(`Type "${text}" into the Notes field`);
    expect(valueOf('notes')).toBe(text);
    expect(task.status, task.error).toBe('completed');
    expect(e.model.calls).toBe(0);
  });

  it('appends to a value longer than the short read and verifies the whole of it', async () => {
    const text = `Line one\n${'x'.repeat(150)}`;
    $<HTMLTextAreaElement>('notes').value = text;
    const { task, e } = await go('Append " 🙂 end" to the Notes field');
    expect(valueOf('notes')).toBe(`${text} 🙂 end`);
    expect(task.status, task.error).toBe('completed');
    expect(e.model.calls).toBe(0);
  });

  it('edits a long multiline value without losing the part a short read leaves out', async () => {
    const text = `Line one 🙂\n\nTODO\u00a0two\n${'y'.repeat(200)}\nlast line`;
    $<HTMLTextAreaElement>('notes').value = text;
    const { task, e } = await go('Replace "TODO" with "DONE" in the Notes field');
    expect(valueOf('notes')).toBe(text.replace('TODO', 'DONE'));
    expect(task.status, task.error).toBe('completed');
    expect(e.model.calls).toBe(0);
  });

  it('does not edit a value too long to read exactly', async () => {
    const text = `TODO ${'z'.repeat(6_000)}`;
    $<HTMLTextAreaElement>('notes').value = text;
    const { task } = await go('Replace "TODO" with "DONE" in the Notes field');
    expect(valueOf('notes')).toBe(text);
    expect(task.status).not.toBe('completed');
  });

  it('a protected field that changed only past the short read is not reported unchanged', async () => {
    const text = `${'b'.repeat(200)} end`;
    $<HTMLTextAreaElement>('bio').value = text;
    $('news').addEventListener('change', () => ($<HTMLTextAreaElement>('bio').value = `${text}!`));
    const { task } = await go('Check the News checkbox. Leave the Bio field unchanged.');
    expect(task.status).not.toBe('completed');
    expect(submits()).toBe(0);
  });
});

describe('saved steps replayed on the page (PERF-12)', () => {
  async function replay(steps: WorkflowStep[], pageObservation: boolean) {
    const e = makeFormEnv({ mode: 'autonomous' });
    const none = async () => { throw new Error('no agent task may start'); };
    const runner = new WorkflowRunner({
      definitions: new MemoryWorkflowDefinitionRepository(),
      runs: new MemoryWorkflowRunRepository(),
      tasks: { startPrepared: none, get: none, pause: none, resume: none, stop: none, busy: () => false, onUpdate: () => () => undefined },
      executeAction: (a, opts) => e.controller.executeAction(a, { initiator: 'workflow', ...opts }),
      getSettings: async () => e.settings,
      getTab: (id) => e.tabs.get(id),
      emit: () => undefined,
      sleep: async () => undefined,
      pageObservation,
    });
    const ended = new Promise<WorkflowRun>((r) => runner.onEnd(r));
    const definition: WorkflowDefinition = { id: 'wf', name: 'Row', description: '', version: 1, parameters: [], steps, completionCriteria: [] };
    await runner.startRow({ id: 'wfr_1', jobId: 'job_1', definition, inputs: {}, tabId: 1 });
    return { run: await ended, scans: e.content.pc.inspector.scans, e };
  }
  const field = { role: 'textbox', name: 'Notes' };
  const type = (id: string, text: string, value = text): WorkflowStep => ({ id, type: 'action', action: { type: 'type', target: field, text }, idempotent: true, require: [{ kind: 'element', target: field }], expect: [{ kind: 'element', target: field, value }] });

  it('checks of one run share the observation until a step changes the page', async () => {
    const steps = [type('a', 'one'), type('b', 'two'), type('c', 'three')];
    const before = await replay(steps, false);
    loadFormPage();
    const after = await replay(steps, true);
    for (const r of [before, after]) expect(r.run.status, r.run.error).toBe('completed');
    expect(valueOf('notes')).toBe('three');
    // Each step is checked before and after: the check after a step also serves the one before the next.
    expect([before.scans, after.scans]).toEqual([6, 4]);
  });

  it('a long value is compared whole: exact text passes, text that differs at its end does not', async () => {
    const text = `Zoë 🙂\n${'x'.repeat(150)} end`;
    expect((await replay([type('a', text)], true)).run.status).toBe('completed');
    expect(valueOf('notes')).toBe(text);
    loadFormPage();
    expect((await replay([type('a', text, `${text.slice(0, -1)}X`)], true)).run.status).not.toBe('completed');
  });

  it('a page whose field has another name stops the saved steps before anything is typed', async () => {
    $('notes-label').textContent = 'Remarks';
    const { run, e } = await replay([type('a', 'one')], true);
    expect(run.status).not.toBe('completed');
    expect(valueOf('notes')).toBe('');
    expect(e.content.calls.filter((c) => c.startsWith('perform'))).toEqual([]);
  });
});

it('no page content reaches the saved task beyond what the engine already reported', async () => {
  const { task } = await go(`Type "Ann" into the City field. ${CHECKS}`);
  expect(JSON.stringify(task)).not.toContain('Synthetic bio');
  const types = task.log.map((l) => (l as { actionType?: BrowserAction['type'] }).actionType);
  expect(types).not.toContain('snapshot');
});
