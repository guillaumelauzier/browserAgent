/** Submitting once and proving it (#364): the real browser layer on a synthetic page in jsdom. Nothing live. */
import { beforeEach, describe, expect, it } from 'vitest';
import { memoryArea } from '../../src/crm/store';
import type { FormPage } from '../../src/jobsearch/application/draft';
import { ApplicationLedger, readReceipt, reconcile, reviewPayload, submitApproved, type ApplicationRecord, type JobContext, type SubmissionApproval } from '../../src/jobsearch/application/submission';
import { AgentError } from '../../src/shared/types/results';
import { documents, el, loadApplication, makePort, sends, target } from './jobFormFixture';

const APPROVAL_TIME = 1_800_000_000_000;
const KEYS = ['job:board-a:1', 'req:example robotics|req12', 'url:https://jobs.example.test/12'];
const ctx = (over: Partial<JobContext> = {}): JobContext => ({ target: target(), jobKeys: KEYS, documents: documents(), deadline: '2027-02-01', ...over });
const THANKS = '<h1>Example Robotics GmbH</h1><p>Thank you for applying. Your application for Data Engineer has been received. Application number: AB-2027-77</p>';

/** The page after Submit. `sends` lives on window, so it survives the change. */
const answerWith = (html: string) => el('application').addEventListener('submit', () => { document.body.innerHTML = html; });

beforeEach(() => {
  loadApplication();
  el('password').parentElement!.remove();
  el('first').value = 'Ada';
  el('last').value = 'Sample';
  el('email').value = 'ada@example.test';
  el('terms').checked = true;
});

function world(area = memoryArea()) {
  let n = 0;
  const { port: browser, asked } = makePort();
  const port = { ...browser, read: browser.readForSubmit!, readForSubmit: undefined };
  const ledger = new ApplicationLedger(area, () => APPROVAL_TIME + n, () => `app-${++n}`);
  const deps = { ledger, port, today: '2027-01-15', wait: async () => undefined, reads: 2 };
  const prepare = async (c = ctx()): Promise<{ id: string; approval: SubmissionApproval }> => {
    const { id } = await ledger.open(c);
    const review = await reviewPayload(await port.read(), c);
    await ledger.awaitApproval(id, review);
    return { id, approval: { id: `ok-${id}-${++n}`, fingerprint: review.fingerprint, approvedAt: APPROVAL_TIME } };
  };
  const only = async (): Promise<ApplicationRecord> => (await ledger.list())[0]!;
  return { area, port, asked, ledger, deps, prepare, only };
}
const settled = (r: Awaited<ReturnType<typeof submitApproved>>) => (r.outcome === 'settled' ? r.record : undefined);

describe('review', () => {
  it('blocks an applicant email that differs from the authorized applicant', async () => {
    const { port } = world();
    el('email').value = 'another@example.test';
    const { problems } = await reviewPayload(await port.read(), ctx());
    expect(problems).toContain('The form’s applicant email differs from the approved applicant.');
    expect(sends()).toEqual([]);
  });

  it('refuses the exact submit click when the rendered identity was changed after review', async () => {
    const { port } = world();
    const page = await port.read();
    const form = page.nativeApplications?.[0];
    expect(form).toBeDefined();
    el('notice').textContent = 'Data Engineer, requisition REQ-12. Signed in as other@example.test';
    await expect(port.click(form!.ref, form!.guard)).rejects.toMatchObject({ code: 'APPROVAL_STALE' });
    expect(sends()).toEqual([]);
  });
  it('a session countdown does not block the approved click, a changed applicant still does', async () => {
    const { port } = world();
    document.body.insertAdjacentHTML('beforeend', '<p id="clock">Your session ends in 14:59</p>');
    const form = (await port.read()).nativeApplications![0]!;
    el('clock').textContent = 'Your session ends in 14:58. Signed in as other@example.test';
    await expect(port.click(form.ref, form.guard)).rejects.toMatchObject({ code: 'APPROVAL_STALE' });
    el('clock').textContent = 'Your session ends in 14:57';
    await port.click(form.ref, form.guard);
    expect(sends()).toEqual(['submit']);
  });
  it('shows exactly what the page would send, the owner’s own entries included', async () => {
    const { port } = world();
    el('salary').value = '100000';
    el('auth-yes').checked = true;
    const { payload, problems } = await reviewPayload(await port.read(), ctx());
    expect(problems).toEqual([]);
    expect(payload).toMatchObject({ employer: 'Example Robotics GmbH', title: 'Data Engineer', requisitionId: 'REQ-12', applicantEmail: 'ada@example.test', documents: [], declarations: [{ label: 'I certify that my answers are true', checked: true }] });
    expect(payload.answers).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'Salary expectation', value: '100000' }), { label: 'Are you authorized to work in Switzerland?', value: 'Yes' }]));
  });
  it('names what is missing and requires an approved file hash for a native submission', async () => {
    const { port } = world();
    el('email').value = '';
    const page = await port.read();
    const file = (name: string, sha256: string): FormPage => ({
      ...page, fields: page.fields.map((f) => f.kind === 'file' ? { ...f, value: name, files: [{ name, sha256 }] } : f),
    });
    expect((await reviewPayload(file('ada-cv.pdf', 'b'.repeat(64)), ctx())).problems).toEqual([
      '“Email *” is required and empty.', 'The attached “ada-cv.pdf” does not match one approved file version.',
    ]);
    expect((await reviewPayload(file('ada-cv.pdf', 'a'.repeat(64)), ctx())).payload.documents).toMatchObject([{ version: '3', sha256: 'a'.repeat(64) }]);
    const signIn = { ...page, nativeApplications: [], fields: [...page.fields, { ref: 'x', key: 'x', kind: 'text' as const, label: 'Password', value: '', required: true, sensitive: true }] };
    expect((await reviewPayload(signIn, ctx())).problems.join()).toContain('Password');
  });
});

describe('submission', () => {
  it('sends an approved application once and confirms it from the receipt', async () => {
    const w = world();
    answerWith(THANKS);
    const { id, approval } = await w.prepare();
    expect(sends()).toEqual([]);
    const r = settled(await submitApproved(id, ctx(), approval, w.deps))!;
    expect(r).toMatchObject({ status: 'confirmed', reference: 'AB-2027-77' });
    expect(r.history.map((h) => h.status)).toEqual(['draft', 'awaiting_approval', 'submitting', 'confirmed']);
    expect(sends()).toEqual(['submit']);
    expect(w.asked).toHaveLength(1); // the browser layer still asks before a submit click
    // The stored record holds no answers.
    expect(JSON.stringify(w.area.data)).not.toContain('ada@example.test');
    expect(await w.ledger.appliedKeys()).toEqual(KEYS);
  });

  it('sends once on a double click', async () => {
    const w = world();
    answerWith(THANKS);
    const { id, approval } = await w.prepare();
    const results = await Promise.allSettled([submitApproved(id, ctx(), approval, w.deps), submitApproved(id, ctx(), approval, w.deps)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(sends()).toEqual(['submit']);
  });

  it('stores the intent before the click', async () => {
    const w = world();
    const { id, approval } = await w.prepare();
    let stored = '';
    el('application').addEventListener('submit', () => { stored = JSON.stringify(w.area.data); });
    await submitApproved(id, ctx(), approval, w.deps);
    expect(stored).toContain('"status":"submitting"');
  });

  it('treats a dropped connection as uncertain, never sends again, and confirms later by reading', async () => {
    const w = world();
    const { id, approval } = await w.prepare();
    let offline = false;
    const port = { click: async (ref: string) => { await w.port.click(ref); offline = true; throw new AgentError('TIMEOUT', 'No answer.', true); }, read: async () => { if (offline) throw new AgentError('NAVIGATION_FAILED', 'Offline.', true); return w.port.read(); } };
    expect(settled(await submitApproved(id, ctx(), approval, { ...w.deps, port }))).toMatchObject({ status: 'uncertain' });
    await expect(submitApproved(id, ctx(), approval, w.deps)).rejects.toMatchObject({ details: { reason: 'duplicate' } });
    await expect(w.ledger.open(ctx())).rejects.toMatchObject({ details: { reason: 'duplicate' } });
    // The form is still open: no proof. Then the confirmation page.
    expect((await reconcile(id, w.deps)).status).toBe('uncertain');
    document.body.innerHTML = THANKS;
    expect((await reconcile(id, w.deps)).status).toBe('confirmed');
    expect(sends()).toEqual(['submit']);
  });

  it('does not accept an acknowledgement that was on the page already after restart', async () => {
    const w = world();
    const old = 'Your application for Data Engineer at Example Robotics has been received.';
    document.body.insertAdjacentHTML('beforeend', `<p>${old}</p>`);
    const { id, approval } = await w.prepare();
    expect(settled(await submitApproved(id, ctx(), approval, w.deps))?.status).toBe('uncertain');
    const freshLedger = new ApplicationLedger(w.area);
    document.body.innerHTML = `<p> ${old.toUpperCase()} </p>`;
    expect((await reconcile(id, { ...w.deps, ledger: freshLedger })).status).toBe('uncertain');
    expect(sends()).toEqual(['submit']);
  });

  it('does not use a stale receipt to identify a new generic acknowledgement after a restart', async () => {
    const w = world();
    const old = 'Your application for Data Engineer at Example Robotics has been received.';
    document.body.insertAdjacentHTML('beforeend', `<p>${old}</p>`);
    const { id, approval } = await w.prepare();
    expect(settled(await submitApproved(id, ctx(), approval, w.deps))?.status).toBe('uncertain');
    document.body.innerHTML = `<p>${old} Application number: OLD-1234.</p><p>Thank you for applying.</p>`;
    const record = await reconcile(id, { ...w.deps, ledger: new ApplicationLedger(w.area) });
    expect(record.status).toBe('submitted');
    expect(record.reference).toBeUndefined();
    expect(sends()).toEqual(['submit']);
  });

  it('is uncertain after a restart in the middle, and can only be sent again after the owner says it did not arrive', async () => {
    const w = world();
    const { id, approval } = await w.prepare();
    const review = await reviewPayload(await w.port.read(), ctx());
    await w.ledger.begin(id, review, approval);
    const after = world(w.area);
    expect(await after.only()).toMatchObject({ status: 'uncertain' });
    await expect(submitApproved(id, ctx(), approval, after.deps)).rejects.toThrow(AgentError);
    expect(sends()).toEqual([]);

    await after.ledger.ownerDecision(id, 'not_sent', 'The employer has no application from me.');
    await expect(submitApproved(id, ctx(), approval, after.deps)).rejects.toMatchObject({ details: { reason: 'not_ready' } });
    await after.ledger.awaitApproval(id, review);
    await expect(submitApproved(id, ctx(), approval, after.deps)).rejects.toMatchObject({ details: { reason: 'approval_used' } });
    answerWith(THANKS);
    const again = await after.prepare();
    expect(settled(await submitApproved(id, ctx(), again.approval, after.deps))!.status).toBe('confirmed');
    expect(sends()).toEqual(['submit']);
  });

  it('refuses the same job on a second board, and asks when only employer and title match', async () => {
    const w = world();
    answerWith(THANKS);
    const first = await w.prepare();
    await submitApproved(first.id, ctx(), first.approval, w.deps);
    await expect(w.ledger.open(ctx({ jobKeys: ['job:board-b:9', KEYS[1]!] }))).rejects.toMatchObject({ details: { reason: 'duplicate' } });

    loadApplication();
    el('password').parentElement!.remove();
    el('first').value = 'Ada';
    el('last').value = 'Sample';
    el('email').value = target().applicantEmail;
    const { requisitionId: _none, ...noRequisition } = target();
    const other = ctx({ jobKeys: ['job:board-b:9'], target: noRequisition });
    const second = await w.prepare(other);
    await expect(submitApproved(second.id, other, second.approval, w.deps)).rejects.toMatchObject({ details: { reason: 'possible_duplicate' } });
    expect(sends()).toEqual([]); // reset by the reload: nothing was sent for the second one
    answerWith(THANKS);
    expect(settled(await submitApproved(second.id, other, { ...second.approval, notDuplicates: [first.id] }, w.deps))!.status).toBe('confirmed');
  });

  it.each([
    ['an edited answer', () => { el('last').value = 'Other'; }, {}],
    ['a changed declaration', () => { el('terms').checked = false; }, {}],
    ['a closed listing', () => undefined, { today: '2027-02-02' }],
    ['another account', () => { el('notice').textContent += '\nSigned in as someone.else@example.test'; }, {}],
    ['another employer', () => { document.title = 'x'; document.querySelector('h1')!.textContent = 'Sample Logistics AG'; }, {}],
    ['a sign-in', () => el('last').insertAdjacentHTML('afterend', '<input type="password" aria-label="Password">'), {}],
  ])('pauses without sending after %s', async (_name, change, over) => {
    const w = world();
    const { id, approval } = await w.prepare();
    change();
    expect((await submitApproved(id, ctx(), approval, { ...w.deps, ...over })).outcome).toBe('paused');
    expect(sends()).toEqual([]);
    expect((await w.only()).status).toBe('awaiting_approval');
  });

  it('pauses on a redirect, a human check and a manual site', async () => {
    const w = world();
    const { id, approval } = await w.prepare();
    const at = (page: Partial<FormPage>) => ({ ...w.deps, port: { ...w.port, read: async () => ({ ...(await w.port.read()), ...page }) } });
    for (const deps of [at({ url: 'https://elsewhere.example.test/apply' }), at({ challenge: true })]) expect((await submitApproved(id, ctx(), approval, deps)).outcome).toBe('paused');
    expect((await submitApproved(id, ctx({ target: target({ mode: 'manual' }) }), approval, w.deps)).outcome).toBe('paused');
    expect(sends()).toEqual([]);
  });

  it('never sends without an approval for this payload', async () => {
    const w = world();
    const { id, approval } = await w.prepare();
    expect((await submitApproved(id, ctx(), { ...approval, fingerprint: 'other' }, w.deps)).outcome).toBe('paused');
    const draft = world();
    const { id: open } = await draft.ledger.open(ctx());
    await expect(submitApproved(open, ctx(), approval, draft.deps)).rejects.toMatchObject({ details: { reason: 'not_ready' } });
    expect(sends()).toEqual([]);
  });

  it('is uncertain when the page itself refuses the form', async () => {
    const w = world();
    el('email').pattern = 'other@example[.]test';
    const { id, approval } = await w.prepare();
    expect(settled(await submitApproved(id, ctx(), approval, w.deps))).toMatchObject({ status: 'uncertain', history: expect.arrayContaining([expect.objectContaining({ evidence: expect.stringContaining('still open') })]) });
    expect(sends()).toEqual([]);
  });

  it('goes back to draft when the click was refused before it reached the page', async () => {
    const w = world();
    const { id, approval } = await w.prepare();
    const port = { ...w.port, click: async () => { throw new AgentError('APPROVAL_REJECTED', 'No.', false); } };
    expect(settled(await submitApproved(id, ctx(), approval, { ...w.deps, port }))!.status).toBe('draft');
  });
});

describe('receipts', () => {
  const record = { employer: 'Example Robotics GmbH', title: 'Data Engineer', requisitionId: 'REQ-12', origins: ['https://jobs.example.test'] };
  const page = (text: string, over: Partial<FormPage> = {}): FormPage => ({ url: 'https://jobs.example.test/done', title: '', text, fields: [], buttons: [], ...over });
  const status = (text: string, over?: Partial<FormPage>, before?: FormPage) => readReceipt(page(text, over), record, before).status;

  it.each([
    'Your application for Data Engineer at Example Robotics has been received.',
    'Ihre Bewerbung als Data Engineer bei Example Robotics ist eingegangen.',
    'Vielen Dank für Ihre Bewerbung bei Example Robotics GmbH.\nStelle: REQ-12',
    'Votre candidature a bien été envoyée.\nExample Robotics, Data Engineer',
    'La candidatura è stata inviata.\nExample Robotics: Data Engineer',
    'تم استلام طلبك\nExample Robotics Data Engineer',
  ])('confirms: %s', (text) => expect(status(text)).toBe('confirmed'));

  it.each([
    'Your application has not been received. Example Robotics, Data Engineer',
    'Once your application has been submitted, Example Robotics will review it. Data Engineer',
    'Sobald Ihre Bewerbung eingegangen ist, melden wir uns. Example Robotics, Data Engineer',
    'Your application for Data Engineer at Example Robotics was sent back because of an error.',
    'Error 500. Example Robotics, Data Engineer',
    'You have already applied? Example Robotics, Data Engineer',
    '',
  ])('does not confirm: %s', (text) => expect(status(text)).toBe('uncertain'));

  it('does not take another job, another site, an open form or an old sentence as proof', () => {
    const text = 'Your application has been received. Example Robotics, Data Engineer';
    expect(status('Your application for Accountant at Example Robotics has been received. Similar opening: Data Engineer.')).toBe('uncertain');
    expect(status(text, { url: 'https://elsewhere.example.test/' })).toBe('uncertain');
    expect(status(text, { challenge: true })).toBe('uncertain');
    expect(status(text, { buttons: [{ ref: 'b', name: 'Submit application' }] })).toBe('uncertain');
    expect(status(text, {}, page(text))).toBe('uncertain');
    expect(status('Thank you for applying. Your application was not submitted. Example Robotics, Data Engineer.')).toBe('uncertain');
  });

  it('holds a different employer, conflicting job references, and multiple application numbers for review', () => {
    expect(status('Your application for Data Engineer at Example Logistics has been received.\nExample Robotics Data Engineer')).toBe('uncertain');
    expect(status('Thank you for applying. Example Robotics Data Engineer\nRequisition: REQ-12\nJob reference: REQ-99')).toBe('submitted');
    expect(status('Your application for Data Engineer at Example Robotics was received. Application number A-1234. Application number B-5678.')).toBe('uncertain');
    expect(status('تم استلام طلبك لوظيفة Accountant لدى Example Robotics.\nExample Robotics Data Engineer')).toBe('uncertain');
  });
});

describe('receipts on a page that lists several applications', () => {
  const record = { employer: 'Example Robotics GmbH', title: 'Data Engineer', requisitionId: 'REQ-12', origins: ['https://jobs.example.test'] };
  const read = (text: string) => readReceipt({ url: 'https://jobs.example.test/status', title: 'My applications', text, fields: [], buttons: [] }, record);

  it.each([
    'Example Robotics\nData Engineer\nREQ-12\nIn progress\nAccountant\nREQ-99\nApplication received',
    'Example Robotics\nAccountant\nApplication received\nApplication number: ACC-7777\nData Engineer\nDraft, not finished',
    'Example Robotics\nData Engineer\nEntwurf\nBuchhaltung\nBewerbung eingegangen',
    'Example Robotics\nData Engineer\nمسودة\nAccountant\nتم استلام الطلب',
  ])('does not credit another entry’s acknowledgement or number: %s', (text) => {
    expect(read(text)).toEqual({ status: 'uncertain', evidence: expect.any(String) });
  });
  it('still confirms an acknowledgement that names the job itself', () => {
    expect(read('Your application for Data Engineer at Example Robotics has been received.\nAccountant\nDraft').status).toBe('confirmed');
  });
  it('reads an employer with its place, and a reference followed by another number', () => {
    expect(read('Your application for Data Engineer at Example Robotics in Zurich has been received.').status).toBe('confirmed');
    expect(read('Thank you for applying.\nExample Robotics\nRequisition: REQ-12 80-100%').status).toBe('confirmed');
    expect(read('Thank you for applying.\nExample Robotics Data Engineer\nRequisition: REQ 12 2 openings').status).toBe('confirmed');
    expect(read('Your application for Data Engineer at Example Robotics Logistics has been received.').status).toBe('uncertain');
  });
});

describe('tracking', () => {
  it('records the owner’s outcomes and exports only chosen ones, without answers', async () => {
    const w = world();
    answerWith(THANKS);
    const { id, approval } = await w.prepare();
    await submitApproved(id, ctx(), approval, w.deps);
    await expect(w.ledger.ownerDecision(id, 'not_sent', 'x')).rejects.toThrow(AgentError);
    await expect(w.ledger.ownerDecision(id, 'rejected', ' ')).rejects.toThrow(AgentError);
    await w.ledger.ownerDecision(id, 'rejected', 'E-mail from the employer.');
    expect(await w.ledger.exportEntries([id])).toEqual([{ id, cells: ['Example Robotics GmbH', 'Data Engineer', 'REQ-12', 'rejected', '2027-01-15', '2027-01-15', 'AB-2027-77'] }]);
    expect(await w.ledger.exportEntries([])).toEqual([]);
  });
  it('dates an application from the last time it was sent, also by hand', async () => {
    let day = 0;
    const ledger = new ApplicationLedger(memoryArea(), () => Date.UTC(2027, 0, ++day), () => 'app');
    const { port } = makePort();
    const c = ctx();
    await ledger.open(c); // 1
    const review = await reviewPayload(await port.read(), c);
    await ledger.awaitApproval('app', review); // 2
    await ledger.begin('app', review, { id: 'ok', fingerprint: review.fingerprint, approvedAt: 0 }); // 3
    await ledger.notSent('app', 'Refused.'); // 4
    expect((await ledger.exportEntries(['app']))[0]!.cells[4]).toBe('');
    await ledger.ownerDecision('app', 'submitted', 'By hand.'); // 5
    await ledger.ownerDecision('app', 'confirmed', 'E-mail.'); // 6
    expect((await ledger.exportEntries(['app']))[0]!.cells.slice(3, 6)).toEqual(['confirmed', '2027-01-05', '2027-01-06']);
  });
  it('refuses records written by another version', async () => {
    const area = memoryArea();
    await area.set({ jobApplications: { version: 2, records: [] } });
    await expect(new ApplicationLedger(area).open(ctx())).rejects.toThrow(/another version/);
  });
});

describe('several windows and the owner’s own word', () => {
  it('two ledgers over one storage let one submission through', async () => {
    const area = memoryArea();
    // Storage answers late, as chrome.storage does; the lock is shared, as navigator.locks is.
    const slow = { data: area.data, get: async (k: string) => { await new Promise((r) => setTimeout(r, 1)); return area.get(k); }, set: async (v: Record<string, unknown>) => { await new Promise((r) => setTimeout(r, 1)); return area.set(v); } };
    let tail: Promise<unknown> = Promise.resolve();
    const lock = <T,>(fn: () => Promise<T>): Promise<T> => {
      const run = tail.then(fn);
      tail = run.catch(() => undefined);
      return run;
    };
    const w = world();
    const a = new ApplicationLedger(slow, undefined, undefined, lock);
    const b = new ApplicationLedger(slow, undefined, undefined, lock);
    const { id } = await a.open(ctx());
    const review = await reviewPayload(await w.port.read(), ctx());
    await a.awaitApproval(id, review);
    await b.list();
    const ok = (n: string) => ({ id: n, fingerprint: review.fingerprint, approvedAt: Date.now() });
    const both = await Promise.allSettled([a.begin(id, review, ok('1')), b.begin(id, review, ok('2'))]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });
  it('lists an in-flight send in another window without reopening it', async () => {
    const area = memoryArea();
    let release!: () => void;
    let clicked!: () => void;
    const active = new Set<string>();
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { clicked = resolve; });
    const dispatch = {
      async run<T>(id: string, send: () => Promise<T>): Promise<T> {
        active.add(id);
        try { return await send(); } finally { active.delete(id); }
      },
      active: async (id: string) => active.has(id),
    };
    const ledger = new ApplicationLedger(area, undefined, undefined, undefined, dispatch);
    const observer = new ApplicationLedger(area, undefined, undefined, undefined, dispatch);
    const { port } = makePort();
    const c = ctx();
    const { id } = await ledger.open(c);
    const review = await reviewPayload(await port.readForSubmit!(), c);
    await ledger.awaitApproval(id, review);
    const interruptedPort = { ...port, click: async () => { clicked(); await gate; } };
    const pending = submitApproved(id, c, { id: 'ok', fingerprint: review.fingerprint, approvedAt: Date.now() },
      { ledger, port: interruptedPort, today: '2027-01-15', wait: async () => {}, reads: 1 });
    await reached;
    try {
      expect((await observer.list())[0]?.status).toBe('submitting');
      await expect(observer.ownerDecision(id, 'not_sent', 'No confirmation yet')).rejects.toThrow();
      await expect(observer.remove(id)).rejects.toThrow();
    } finally { release(); }
    expect(settled(await pending)?.status).toBe('uncertain');
  });
  it('a click refused while another window opened is still known as not sent', async () => {
    const w = world();
    const { id, approval } = await w.prepare();
    const port = { read: w.port.read, click: async () => { await new ApplicationLedger(w.area).list(); throw new AgentError('APPROVAL_REJECTED', 'No.', false); } };
    expect(settled(await submitApproved(id, ctx(), approval, { ...w.deps, port }))?.status).toBe('draft');
    expect(sends()).toEqual([]);
  });
  it('an application the owner sent counts, until it is removed', async () => {
    const w = world();
    const { id } = await w.ledger.open(ctx());
    expect((await w.ledger.ownerDecision(id, 'submitted', 'I pressed Submit myself.')).status).toBe('submitted');
    await expect(w.ledger.open(ctx())).rejects.toThrow('already have an application');
    await expect(w.ledger.ownerDecision(id, 'submitted', 'Again.')).rejects.toThrow();
    await w.ledger.remove(id);
    expect(await w.ledger.list()).toEqual([]);
  });
  it('a reopened draft looks for its receipt only on the sites confirmed this time', async () => {
    const w = world();
    await w.ledger.open(ctx({ target: { ...target(), origins: ['https://old.example.test'] } }));
    expect((await w.ledger.open(ctx())).origins).toEqual(target().origins);
  });
  it('one that is being sent cannot be removed', async () => {
    const w = world();
    const { id, approval } = await w.prepare();
    await w.ledger.begin(id, await reviewPayload(await w.port.read(), ctx()), approval);
    await expect(w.ledger.remove(id)).rejects.toThrow('being sent');
  });
});
