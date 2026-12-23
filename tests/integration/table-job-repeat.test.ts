/**
 * PERF-12 (#174), table-job opt-in: the agent does one row, the other rows repeat its verified steps with 0 model
 * calls. Real orchestrator, controller (policy, approvals), workflow runner and job runner; fake page and model.
 * Oracles independent of the code under test: the page's own list of submissions, the model's call count and the
 * approvals asked.
 */
import { describe, expect, it } from 'vitest';
import { repeatJob, rowModel } from './repeatHarness';

const ADA = { name: 'Ada Example', email: 'ada@example.test' };
const BEN = { name: 'Ben Example', email: 'ben@example.test' };
const CY = { name: 'Cy Example', email: 'cy@example.test' };
const text = (j: { log: { text: string }[] }) => j.log.map((l) => l.text).join('\n');

const SITE = 'https://forms.example.test';
const urlColumns = {
  columns: [
    { index: 1, header: 'Page', variable: 'url', role: 'input' as const },
    { index: 2, header: 'Name', variable: 'name', role: 'input' as const },
  ],
  instruction: 'Open {{url}}, type {{name}} into Name, then click Submit.',
};
/** A job whose rows each open their own page and submit its form. `sent` is what each page received, by address. */
async function urlJob(urls: string[]) {
  const sent: string[] = [];
  const s = await repeatJob({
    rows: [['Page', 'Name'], ...urls.map((u, i) => [u, `Person ${i + 1}`])],
    config: urlColumns,
    decide: (c) => {
      if (c.purpose !== 'decide') return rowModel(c);
      const at = /^URL: (.*)$/m.exec(c.user)?.[1] ?? '';
      const value = (k: string) => new RegExp(`"${k}":"([^"]*)"`).exec(c.user)?.[1] ?? '';
      if (at.endsWith('/thanks') && /click/i.test(c.user.split('RECENT HISTORY')[1] ?? '')) return { name: 'step_done', args: { evidence: 'The thank-you page is shown.' } };
      if (at !== value('url')) return { name: 'navigate', args: { url: value('url') } };
      if (!/"Name"[^\n]*value=/.test(c.user)) return { name: 'type_text', args: { ref: 'e1', text: value('name') } };
      return { name: 'click', args: { ref: 'e3' } };
    },
  });
  const form = s.pages[`${SITE}/contact`]!;
  for (const u of urls) {
    s.pages[u] = { ...form, url: u };
    s.onSubmit[u] = `${SITE}/thanks`;
  }
  s.hooks.beforeClick = () => sent.push(`${s.site.tabs.tabs.get(1)!.url} ${s.site.fields().Name}`);
  return { ...s, sent };
}

describe('table job: rows that open an address from the table', () => {
  it('repeats the steps on each row’s own page with 0 model calls, and asks for each Submit', async () => {
    const urls = [`${SITE}/p/alpha`, `${SITE}/p/beta`, `${SITE}/p/gamma`];
    const s = await urlJob(urls);
    const job = await s.start();
    expect(job.status).toBe('completed');
    expect(s.sent).toEqual(urls.map((u, i) => `${u} Person ${i + 1}`));
    expect([2, 3, 4].map((r) => job.rows[r]?.repeated)).toEqual([undefined, true, true]);
    expect(s.env.approvalsAsked).toBe(3);
    const one = await urlJob(urls.slice(0, 1));
    await one.start();
    expect(s.model.calls.length).toBe(one.model.calls.length);
    expect(JSON.stringify(job.compiled)).not.toContain('/p/alpha');
  });

  it.each([
    ['on another site', 'https://other.example.net/p/beta', /another site/],
    ['shaped to carry data out', `${SITE}/p/beta?d=${'x'.repeat(150)}`, /has to ask about/],
  ])('an address %s goes to the agent, which asks the owner as before', async (_n, url, why) => {
    const s = await urlJob([`${SITE}/p/alpha`, url, `${SITE}/p/gamma`]);
    const job = await s.start();
    expect(job.rows[3]?.repeated).toBeUndefined();
    expect(text(job)).toMatch(why);
    expect(s.sent[1]).toBe(`${url} Person 2`);
    // One approval per Submit, and one for opening that address.
    expect(s.env.approvalsAsked).toBe(4);
  });

  it('a rejected address is never opened', async () => {
    const other = 'https://other.example.net/p/beta';
    const s = await urlJob([`${SITE}/p/alpha`, other]);
    let asked = 0;
    s.approveWith(() => ++asked === 1);
    await s.start();
    expect(s.sent).toEqual([`${SITE}/p/alpha Person 1`]);
    expect(s.site.tabs.tabs.get(1)!.url).toBe(`${SITE}/thanks`);
  });
});

describe('table job: repeat the first row without the model', () => {
  it('rows 2 and 3 make 0 model calls, send their own values once, and ask for the same approvals', async () => {
    const off = await repeatJob({ config: { repeatSteps: false } });
    expect((await off.start()).status).toBe('completed');
    const on = await repeatJob();
    const job = await on.start();
    expect(job.status).toBe('completed');
    for (const s of [off, on]) {
      expect(s.submitted).toEqual([ADA, BEN, CY]);
      expect(await s.statuses()).toEqual(['done', 'done', 'done']);
    }
    const one = await repeatJob({ rows: [['Name', 'Email'], [ADA.name, ADA.email]] });
    await one.start();
    expect(on.rowCalls()).toBe(one.rowCalls());
    expect(off.rowCalls()).toBeGreaterThan(on.rowCalls() * 2);
    // Every Submit asked, with or without the model: nothing approved for row 1 is reused.
    expect(on.env.approvalsAsked).toBe(3);
    expect(on.env.approvalsAsked).toBe(off.env.approvalsAsked);
    expect([2, 3, 4].map((r) => job.rows[r]?.repeated)).toEqual([undefined, true, true]);
    // Neither the job log nor what is left of the runs holds the rows' values.
    expect(text(job)).not.toContain('example.test’');
    expect(JSON.stringify(job.compiled)).not.toMatch(/Ada|ada@/);
    expect(await on.runs.listRuns()).toEqual([]);
  });

  it('is off by default, and the plan approval is still asked', async () => {
    const s = await repeatJob({ config: { repeatSteps: false } });
    const job = await s.start();
    expect(job.compiled).toBeUndefined();
    expect(text(job)).toContain('Plan approved');
  });

  it('a page that changed before anything was sent goes back to the agent, whose row is compiled again', async () => {
    const s = await repeatJob({ rows: [['Name', 'Email'], [ADA.name, ADA.email], [BEN.name, BEN.email], [CY.name, CY.email]] });
    s.hooks.beforeClick = () => {
      const form = Object.values(s.pages)[0]!;
      form.elements = form.elements.map((e) => (e.name === 'Name' ? { ...e, name: 'Full name' } : e));
    };
    const job = await s.start();
    expect(job.status).toBe('completed');
    expect(s.submitted).toEqual([ADA, BEN, CY]);
    expect([2, 3, 4].map((r) => job.rows[r]?.repeated)).toEqual([undefined, undefined, true]);
    expect(text(job)).toMatch(/does not match the saved steps/);
  });

  it('a form that is not accepted never counts as done: the row waits for the owner and is not sent twice', async () => {
    const s = await repeatJob();
    let n = 0;
    s.hooks.beforeClick = () => {
      if (++n === 2) delete s.onSubmit[Object.keys(s.onSubmit)[0]!];
    };
    const job = await s.start();
    expect(job.status).toBe('awaiting_user');
    expect(job.error).toMatch(/Row 3: .*may or may not have happened/);
    expect(s.submitted).toEqual([ADA, BEN]);
    expect((await s.statuses())[1]).toBe('processing');
    // The owner looks at the page and says it was done: the job goes on.
    s.onSubmit['https://forms.example.test/contact'] = 'https://forms.example.test/thanks';
    await s.workflows.resolve(job.current!.runId!, 'mark_done');
    const end = await s.settle();
    expect(end.status).toBe('completed');
    expect(end.error).toBeUndefined();
    expect(s.submitted).toEqual([ADA, BEN, CY]);
  });

  it('a page that changed after something was sent is the owner’s to settle: the agent never sends the row again', async () => {
    const DONE = 'https://forms.example.test/done';
    const THANKS = 'https://forms.example.test/thanks';
    const s = await repeatJob({
      decide: (c) => (c.purpose !== 'decide' ? rowModel(c) : c.user.includes(`URL: ${DONE}\n`) ? { name: 'step_done', args: { evidence: 'Finished.' } } : c.user.includes(`URL: ${THANKS}\n`) ? { name: 'click', args: { ref: 'e1' } } : rowModel(c)),
    });
    s.pages[DONE] = { ...s.pages[THANKS]!, url: DONE, title: 'Done', headings: ['Done'] };
    s.onSubmit[THANKS] = DONE;
    const next = s.pages['https://forms.example.test/contact']!.elements[2]!;
    s.pages[THANKS]!.elements = [{ ...next, ref: 'e1', name: 'Next' }];
    let n = 0;
    s.hooks.beforeClick = () => {
      if (++n === 3) s.pages[THANKS]!.elements = []; // row 3: sent, and then no "Next"
    };
    const job = await s.start();
    expect(job.compiled?.definition.steps).toHaveLength(5);
    expect(job.status).toBe('paused');
    expect(job.error).toMatch(/Row 3: .*TARGET_NOT_FOUND/);
    expect(s.submitted).toEqual([ADA, BEN]);
    expect(job.current).toMatchObject({ row: 3, runId: expect.any(String) });
  });

  it('a rejected approval pauses the job; the agent does not try the row another way', async () => {
    const s = await repeatJob();
    let asked = 0;
    s.approveWith(() => ++asked !== 2);
    const job = await s.start();
    expect(job.status).toBe('paused');
    expect(job.error).toMatch(/rejected/i);
    expect(s.submitted).toEqual([ADA]);
    const calls = s.model.calls.length;
    await s.runner.resume(job.id);
    expect((await s.settle()).status).toBe('completed');
    expect(s.submitted).toEqual([ADA, BEN, CY]);
    expect(s.model.calls.length).toBe(calls);
  });

  it('stopping the steps in the Workflows tab skips the row and pauses; stopping the job sends nothing more', async () => {
    const s = await repeatJob();
    let asked = 0;
    s.approveWith(() => ++asked !== 2);
    const job = await s.start();
    await s.workflows.stop(job.current!.runId!);
    let now = await s.settle();
    expect(now).toMatchObject({ status: 'paused', cursor: 2 });
    expect(await s.statuses()).toEqual(['done', 'stopped', '']);
    await s.runner.stop(job.id);
    now = await s.settle();
    expect(now.status).toBe('stopped');
    expect(s.submitted).toEqual([ADA]);
  });

  it('a worker restart after the click: the row is not sent again; the page settles it', async () => {
    const s = await repeatJob();
    let n = 0;
    s.hooks.beforeClick = () => {
      // The worker is gone at the moment of row 3's click: the old engines never see its result.
      if (++n === 2) s.freeze();
    };
    await s.start();
    expect(s.submitted).toEqual([ADA, BEN]);
    s.thaw();
    await s.restart();
    let job = await s.settle();
    expect(job.status).toBe('paused');
    await s.runner.resume(job.id);
    job = await s.settle();
    expect(job.status).toBe('awaiting_user');
    await s.workflows.resolve(job.current!.runId!, 'verify');
    job = await s.settle();
    expect(job.status).toBe('completed');
    expect(s.submitted).toEqual([ADA, BEN, CY]);
  });

  it('a restart before the run was created starts the row again, once', async () => {
    const s = await repeatJob();
    let asked = 0;
    s.approveWith(() => ++asked !== 2);
    const job = await s.start();
    await s.runs.deleteRun(job.current!.runId!);
    await s.runner.resume(job.id);
    expect((await s.settle()).status).toBe('completed');
    expect(s.submitted).toEqual([ADA, BEN, CY]);
  });

  it('a LinkedIn row stays manual, and the rows after it repeat the steps', async () => {
    const s = await repeatJob({ rows: [['Name', 'Email'], [ADA.name, ADA.email], ['https://www.linkedin.com/in/synthetic-person', 'x@example.test'], [CY.name, CY.email]] });
    let job = await s.start();
    expect(job.status).toBe('awaiting_user');
    expect(job.current).toMatchObject({ row: 3, manual: { reason: 'linkedin' } });
    expect(job.current?.runId).toBeUndefined();
    expect(s.submitted).toEqual([ADA]);
    await s.runner.submitManual(job.id, { skip: true });
    job = await s.settle();
    expect(job.status).toBe('completed');
    expect(job.rows[4]?.repeated).toBe(true);
    expect(s.submitted).toEqual([ADA, CY]);
  });

  it('a tab that is on another site is not used to repeat steps: the agent takes the row', async () => {
    const s = await repeatJob();
    let asked = 0;
    const other = 'https://other.example.net/';
    s.pages[other] = { ...s.pages['https://forms.example.test/thanks']!, url: other };
    s.onSubmit['https://forms.example.test/contact'] = 'https://forms.example.test/thanks';
    s.approveWith(() => ++asked !== 2);
    const job = await s.start();
    await s.workflows.stop(job.current!.runId!);
    await s.settle();
    const tab = s.site.tabs.tabs.get(1)!;
    s.site.tabs.tabs.set(1, { ...tab, url: other });
    await s.runner.resume(job.id);
    const end = await s.settle();
    expect(end.rows[4]?.repeated).toBeUndefined();
    expect(end.log.filter((l) => l.row === 4).map((l) => l.text)).toContain('Agent started.');
  });

  it('a row with a blank value goes to the agent', async () => {
    const s = await repeatJob({ rows: [['Name', 'Email'], [ADA.name, ADA.email], ['Ben Example', ''], [CY.name, CY.email]], decide: (c) => (/"email":""/.test(c.user) ? { name: 'step_done', args: { evidence: 'No address to send to.' } } : rowModel(c)) });
    const job = await s.start();
    expect(job.status).toBe('completed');
    expect(job.rows[3]?.repeated).toBeUndefined();
    expect(job.rows[4]?.repeated).toBe(true);
    expect(s.submitted).toEqual([ADA, CY]);
  });

  it.each([
    ['an output column', { columns: [{ index: 1, header: 'Name', variable: 'name', role: 'input' as const }, { index: 2, header: 'Email', variable: 'email', role: 'input' as const }, { index: 3, header: 'Ticket', variable: 'ticket', role: 'output' as const }], statusColumn: 4 }, /output columns/],
    ['a condition', { instruction: 'Type {{name}} into Name and {{email}} into Email, then click Submit if the form is free.' }, /depends on the row/],
  ])('refuses %s: the agent does every row', async (_n, config, why) => {
    const s = await repeatJob({ rows: [['Name', 'Email', 'Ticket', 'Agent status'], [ADA.name, ADA.email, '', ''], [BEN.name, BEN.email, '', '']], config });
    const job = await s.start();
    expect(job.compiled).toBeUndefined();
    expect(text(job)).toMatch(why);
    expect(s.submitted).toEqual([ADA, BEN]);
  });
});
