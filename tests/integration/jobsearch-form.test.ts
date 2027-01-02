/** Preparing an application (#363) through the real browser layer on a synthetic page in jsdom. Not live-certified. */
import { beforeEach, describe, expect, it } from 'vitest';
import { fieldsOf } from '../../src/jobsearch/application/browserForm';
import { fillStep, goToNextStep, manualHandoff, planStep, withoutFields, type FormPort, type StepPlan, type TransmissionKind } from '../../src/jobsearch/application/draft';
import { factFor, isFinalSubmit, isNextStep, ownerOnly } from '../../src/jobsearch/application/fields';
import { formSite } from '../../src/jobsearch/application/site';
import { configureLogging, recentLogs } from '../../src/shared/logging/logger';
import { stoppable } from '../../src/ui/components/candidate/FormFillCard';
import { documents, el, facts, loadApplication, makePort, sends, target } from './jobFormFixture';

const KNOWN = ['first', 'last', 'email', 'phone', 'street', 'zip', 'city', 'canton', 'country', 'linkedin', 'github', 'site', 'employer', 'jobtitle', 'years', 'degree', 'uni', 'notice-period', 'heard', 'why'];
const OWNER = ['ref-email', 'salary', 'gender', 'password', 'cv'];

beforeEach(() => loadApplication());

const plan = async (port: FormPort, t = target(), f = facts()) => planStep(await port.read(), t, f, documents(), !!port.attach);
const fill = (port: FormPort, p: StepPlan, allow: TransmissionKind[] = [], t = target()) => fillStep(port, t, facts(), documents(), p, { planId: p.id, allow });

describe('a 20-field application', () => {
  it('leaves invalid native answers and revoked facts untouched', async () => {
    const { port, performed } = makePort();
    const approved = facts();
    const invalid = approved.map((fact) => fact.key === 'email' ? { ...fact, value: 'invalid address' } : fact);
    const check = await plan(port, target(), invalid);
    expect(check.entries.find((entry) => entry.sourceId === 'f-email')).toMatchObject({ action: 'owner', reason: expect.stringContaining('email format') });
    const reviewed = await plan(port);
    const now = approved.map((fact) => fact.key === 'first_name' ? { ...fact, approved: false } : fact);
    const result = await fillStep(port, target(), now, documents(), reviewed, { planId: reviewed.id, allow: [] });
    expect(result.stopped?.reason).toBe('field_changed');
    expect(performed).toEqual([]);
    expect(sends()).toEqual([]);
  });

  it('stops at a new duplicate field after approving an otherwise unambiguous draft', async () => {
    el('first').addEventListener('input', () => el('last').closest('label')!.insertAdjacentHTML('afterend', '<label>Last name <input id="extra-last"></label>'));
    const { port } = makePort();
    const result = await fill(port, await plan(port));
    expect(result.stopped?.reason).toBe('field_changed');
    expect(el('first').value).toBe('Ada');
    expect(el('last').value).toBe('');
    expect(el('extra-last').value).toBe('');
    expect(sends()).toEqual([]);
  });
  it('fills every known field, leaves the rest to the owner and sends nothing', async () => {
    const { port, performed, asked } = makePort();
    const p = await plan(port);
    expect(KNOWN.every((id) => !el(id).value)).toBe(true); // a plan changes nothing
    expect(p.entries.filter((e) => e.action === 'fill')).toHaveLength(20);
    expect(p.entries.find((e) => e.label.startsWith('Country'))).toMatchObject({ before: 'Please choose', after: 'Switzerland', source: 'CV, version 3' });
    expect(p.transmissions).toEqual([]);

    const r = await fill(port, p);
    expect(r).toMatchObject({ status: 'prepared' });
    expect(r.verified).toHaveLength(20);
    expect(r).not.toHaveProperty('next');
    expect([el('first').value, el('country').value, el('degree').value, el('years').value, el('why').value]).toEqual(['Ada', 'CH', 'Master', '6', 'I like robots.']);
    expect(KNOWN.filter((id) => !el(id).value)).toEqual([]);
    expect(OWNER.map((id) => el(id).value)).toEqual(['', '', '', '', '']);
    expect([el('auth-yes').checked, el('auth-no').checked, el('terms').checked]).toEqual([false, false, false]);
    expect(r.owner.map((e) => e.topic).filter(Boolean).sort()).toEqual(['credentials', 'demographic', 'eligibility', 'eligibility', 'legal', 'salary', 'third_party']);
    expect(sends()).toEqual([]);
    expect(performed).toHaveLength(20);
    expect(asked).toEqual([]);

    // Again: everything is already there, so nothing is typed.
    const again = await plan(port);
    expect(again.entries.filter((e) => e.action === 'fill')).toEqual([]);
    await fill(port, again);
    expect(performed).toHaveLength(20);
  });

  it('leaves unapproved, conflicting and already answered fields alone', async () => {
    const { port } = makePort();
    el('city').value = 'Bern';
    const f = facts();
    f.find((x) => x.key === 'github')!.approved = false;
    f.push({ id: 'f-email-2', key: 'email', value: 'other@example.test', source: 'CV, version 2', approved: true });
    const p = await plan(port, target(), f);
    const reason = (label: string) => p.entries.find((e) => e.label.startsWith(label) && e.section !== 'References')!.reason;
    expect([reason('City'), reason('GitHub'), reason('Email')]).toEqual(['Already holds another answer.', 'Your answer to this is not approved yet.', 'Several approved answers fit. Choose one.']);
    await fillStep(port, target(), f, documents(), p, { planId: p.id, allow: [] });
    expect([el('city').value, el('github').value, el('email').value]).toEqual(['Bern', '', '']);
  });

  it('does not choose between two fields with the same name and section', async () => {
    el('phone').parentElement!.insertAdjacentHTML('afterend', '<label>Mobile phone <input id="phone2"></label>');
    const { port } = makePort();
    const p = await plan(port);
    expect(p.entries.filter((e) => e.label === 'Mobile phone').map((e) => e.action)).toEqual(['owner', 'owner']);
    await fill(port, p);
    expect([el('phone').value, el('phone2').value]).toEqual(['', '']);
  });

  it('finds an input again after the page replaced it, and stops when the page drops a value', async () => {
    el('first').addEventListener('input', () => { const e = el('last'); e.replaceWith(e.cloneNode(true)); });
    let replaced = false;
    const { port } = makePort({ before: (body) => {
      if (body.type !== 'perform' || replaced || !el('first').value) return;
      replaced = true;
      const e = el('last');
      const copy = e.cloneNode(true) as HTMLInputElement;
      e.replaceWith(copy);
    } });
    const r = await fill(port, await plan(port));
    expect(replaced).toBe(true);
    expect(r.status).toBe('prepared');
    expect(el('last').value).toBe('Sample');

    loadApplication();
    el('email').addEventListener('input', () => { el('first').value = ''; });
    const dropped = await fill(port, await plan(port));
    expect(dropped.stopped).toMatchObject({ reason: 'value_not_kept', detail: expect.stringContaining('First name') });
  });

  it('returns fields that appear while filling as a new plan instead of filling them unseen', async () => {
    el('country').addEventListener('change', () => el('zip').closest('fieldset')!.insertAdjacentHTML('beforeend', '<label>Full name <input id="full"></label>'));
    const { port } = makePort();
    const f = [...facts(), { id: 'f-full', key: 'full_name' as const, value: 'Ada Sample', source: 'CV, version 3', approved: true }];
    const p = await plan(port, target(), f);
    const r = await fillStep(port, target(), f, documents(), p, { planId: p.id, allow: [] });
    expect(el('full').value).toBe('');
    expect(r.next!.entries.filter((e) => e.action === 'fill').map((e) => [e.label, e.after])).toEqual([['Full name', 'Ada Sample']]);
    await fillStep(port, target(), f, documents(), r.next!, { planId: r.next!.id, allow: [] });
    expect(el('full').value).toBe('Ada Sample');
  });
});

describe('page and applicant checks', () => {
  it('requires all explicit requisitions to agree with the selected job', async () => {
    el('notice').textContent += '\nRequisition ID: REQ-12\nJob reference: REQ-99';
    const { port } = makePort();
    await expect(plan(port)).rejects.toMatchObject({ details: { reason: 'wrong_job' } });
  });
  it.each([
    ['unapproved_origin', () => target({ origins: ['https://jobs.example.test'] })],
    ['wrong_employer', () => target({ employer: 'Sample Logistics AG' })],
    ['changed_applicant', () => { el('notice').textContent += '\nSigned in as someone.else@example.test'; return target(); }],
    ['manual_only', () => target({ mode: 'manual' })],
  ])('refuses to plan or fill: %s', async (reason, change) => {
    const { port, performed } = makePort();
    const p = await plan(port);
    const t = change();
    await expect(plan(port, t)).rejects.toMatchObject({ details: { reason } });
    expect((await fill(port, p, [], t)).stopped).toMatchObject({ reason });
    expect(performed).toEqual([]);
  });

  it('stops in the middle when the page changes employer or announces autosave', async () => {
    for (const [text, reason] of [['Sample Logistics AG', 'wrong_employer'], ['Example Robotics GmbH. Draft saved.', 'not_authorized']] as const) {
      loadApplication();
      const { port } = makePort();
      const p = await plan(port);
      el('last').addEventListener('input', () => { document.title = text; document.querySelector('h1')!.textContent = text; });
      const r = await fill(port, p);
      expect(r.stopped!.reason).toBe(reason);
      expect(el('email').value).toBe('');
    }
  });

  it('needs its own authorization for a page that saves while typing, bound to the reviewed plan', async () => {
    el('notice').textContent += ' Your answers are saved automatically.';
    const { port, performed } = makePort();
    const p = await plan(port);
    expect(p.transmissions).toMatchObject([{ kind: 'autosave', origin: document.location.origin }]);
    expect((await fill(port, p)).stopped!.reason).toBe('not_authorized');
    expect((await fillStep(port, target(), facts(), documents(), p, { planId: 'another', allow: ['autosave'] })).stopped!.reason).toBe('not_authorized');
    expect(performed).toEqual([]);
    expect((await fill(port, p, ['autosave'])).status).toBe('prepared');
  });

  it('stops when a page submits the form by itself', async () => {
    el('city').addEventListener('input', () => el<HTMLFormElement>('application').requestSubmit());
    const { port } = makePort();
    const r = await fill(port, await plan(port));
    expect(r.stopped!.reason).toBe('page_submitted');
    expect(el('canton').value).toBe('');
  });
});

describe('attachments', () => {
  const withAttach = (sha256: string, name = 'ada-cv.pdf') => {
    const { port } = makePort();
    const attached: string[] = [];
    const wrapped: FormPort = { ...port,
      read: async () => { const page = await port.read(); return { ...page, fields: page.fields.map((f) => (f.kind === 'file' && attached.length ? { ...f, value: `C:\\fakepath\\${attached[0]}` } : f)) }; },
      attach: async () => { attached.push(name); return { name, sha256 }; } };
    return { port: wrapped, attached };
  };
  it('names the approved file and version, and asks the owner to attach it when the browser cannot', async () => {
    const p = await plan(makePort().port);
    expect(p.entries.find((e) => e.kind === 'file')).toMatchObject({ action: 'owner', after: 'ada-cv.pdf', source: 'ada-cv.pdf, version 3', reason: 'Attach this file yourself.' });
    const missing = planStep(await makePort().port.read(), target(), facts(), documents().map((d) => ({ ...d, approved: false })));
    expect(missing.entries.find((e) => e.kind === 'file')).toMatchObject({ action: 'owner', reason: 'This document version is not approved.' });
  });
  it('uploads only when authorized and checks that the page holds the approved version', async () => {
    const ok = withAttach('a'.repeat(64));
    const p = await plan(ok.port);
    expect(p.transmissions).toMatchObject([{ kind: 'upload', detail: expect.stringContaining('version 3') }]);
    expect((await fill(ok.port, p)).stopped!.reason).toBe('not_authorized');
    expect(ok.attached).toEqual([]);
    expect((await fill(ok.port, p, ['upload'])).status).toBe('prepared');

    loadApplication();
    const old = withAttach('b'.repeat(64));
    expect((await fill(old.port, await plan(old.port), ['upload'])).stopped!.reason).toBe('attachment_mismatch');
  });
});

describe('steps', () => {
  it('goes to the next step only when allowed, and never presses a submit button', async () => {
    const { port } = makePort();
    expect((await goToNextStep(port, target(), [])).stopped!.reason).toBe('not_authorized');
    expect(sends()).toEqual([]);
    expect((await goToNextStep(port, target(), ['next_step'])).stopped).toBeUndefined();
    expect(sends()).toEqual(['next']);
    el('next').remove();
    expect((await goToNextStep(port, target(), ['next_step'])).stopped!.reason).toBe('no_next_step');
    expect(sends()).toEqual(['next']);
  });
  it('refuses a next step on another site before going there', async () => {
    el('next').outerHTML = '<a id="next" href="https://ats.example.test/step-2">Next</a>';
    const { port, performed } = makePort();
    expect((await goToNextStep(port, target(), ['next_step'])).stopped).toMatchObject({ reason: 'unapproved_origin', detail: expect.stringContaining('ats.example.test') });
    expect(performed).toEqual([]);
  });
  it('tells next from submit in five languages', () => {
    for (const n of ['Next', 'Save and continue', 'Weiter', 'Suivant', 'Avanti', 'التالي']) expect(isNextStep(n), n).toBe(true);
    for (const n of ['Submit application', 'Continue and submit', 'Bewerbung absenden', 'Envoyer ma candidature', 'Invia candidatura', 'إرسال الطلب']) expect([isNextStep(n), isFinalSubmit(n)], n).toEqual([false, true]);
  });
});

describe('field recognition', () => {
  it('reads labels in German, French, Italian and Arabic', () => {
    const key = (label: string) => factFor({ label, kind: 'text' }, facts())[0]?.key;
    expect(['Vorname', 'Nachname *', 'Prénom', 'Nom', 'Cognome', 'E-Mail-Adresse', 'PLZ', 'Kündigungsfrist', 'المدينة', 'الهاتف'].map(key)).toEqual(['first_name', 'last_name', 'first_name', 'last_name', 'last_name', 'email', 'postal_code', 'notice_period', 'city', 'phone']);
    const topic = (label: string) => ownerOnly({ label, kind: 'text' });
    expect(['Gehaltsvorstellung', 'Geburtsdatum', 'Nationalité', 'Unterschrift', 'Codice fiscale', 'J’accepte les conditions', 'تصريح عمل'].map(topic)).toEqual(['salary', 'demographic', 'eligibility', 'signature', 'credentials', 'legal', 'eligibility']);
  });
  it('does not answer a longer question that merely mentions a known word', () => {
    expect(factFor({ label: 'Which city would you like to work in and why?', kind: 'text' }, facts())).toEqual([]);
  });
  it('gives the owner the approved answers for a manual site, without reading a page', () => {
    const list = manualHandoff([...facts(), { id: 'x', key: 'email', value: 'no@example.test', source: 'old', approved: false }], documents());
    expect(list).toHaveLength(21);
    expect(JSON.stringify(list)).not.toContain('no@example.test');
  });
  it('never reads the value of a password field', () => {
    expect(fieldsOf([{ ref: 'e1', role: 'textbox', name: 'Password', tag: 'input', type: 'password', value: 'secret', sensitiveField: 'password', editable: true, visible: true, inViewport: true, box: { x: 0, y: 0, width: 1, height: 1 } }])).toMatchObject([{ value: '', sensitive: true }]);
  });
});

describe('answers stay out of the records', () => {
  const ANSWERS = ['ada@example.test', 'I like robots.', 'Zurich', 'Switzerland', 'Master'];
  it('keeps no answer in the timeline, the audit log or the log, and still says what was done', async () => {
    configureLogging({ level: 'debug', sinks: [] });
    const { port, audit, timeline } = makePort({}, true);
    const p = await plan(port);
    expect((await fill(port, p)).verified).toHaveLength(20);
    // A failing action too: its message may quote the answer.
    await expect(port.select(p.entries.find((e) => e.label.startsWith('Country'))!.field, 'Zurich')).rejects.toThrow();
    const records = { timeline, audit: audit.entries, log: recentLogs() };
    for (const [where, r] of Object.entries(records)) for (const a of ANSWERS) expect(JSON.stringify(r), `${where}: ${a}`).not.toContain(a);
    expect(audit.entries.filter((e) => e.actionType === 'type' && e.outcome === 'success')).toHaveLength(18);
    expect(audit.entries.find((e) => e.actionType === 'type')).toMatchObject({ action: { text: '[3 chars]' }, origin: document.location.origin, targetSummary: 'textbox' });
    expect(audit.entries.find((e) => e.actionType === 'select')).toMatchObject({ action: { value: '[hidden]' } });
  });
  it('other actions are recorded as before', async () => {
    const { port, audit, timeline } = makePort();
    await fill(port, await plan(port));
    expect(JSON.stringify(timeline)).toContain('Zurich');
    expect(audit.entries.find((e) => e.actionType === 'select')).toMatchObject({ action: { value: 'Switzerland' } });
  });
});

describe('leaving a field out', () => {
  it('is a different plan, and that field is not touched', async () => {
    const { port } = makePort();
    const p = await plan(port);
    const city = p.entries.find((e) => e.label.startsWith('City'))!;
    const less = withoutFields(p, new Set([city.field]));
    expect(less.id).not.toBe(p.id);
    expect((await fillStep(port, target(), facts(), documents(), less, { planId: p.id, allow: [] })).stopped?.reason).toBe('not_authorized');
    expect((await fill(port, less)).verified).toHaveLength(19);
    expect([el('city').value, el('zip').value]).toEqual(['', '8000']);
  });
});

describe('stopping', () => {
  it('changes nothing after Stop, keeps what was typed, and never presses a button', async () => {
    const { port, performed } = makePort();
    const guarded = stoppable(port, () => performed.length >= 2);
    const p = await plan(guarded);
    await expect(fill(guarded, p)).rejects.toThrow('You stopped it.');
    expect([el('first').value, el('last').value, el('email').value, performed.length]).toEqual(['Ada', 'Sample', '', 2]);
    await expect(guarded.click('any')).rejects.toThrow('never presses');
    expect(sends()).toEqual([]);
  });
});

describe('where a form may be filled in', () => {
  const at = (url?: string) => formSite(url, 'Example Robotics GmbH', Date.parse('2026-12-23'));
  it.each([
    ['https://careers.example.test/apply/12?x=1', 'https://careers.example.test'],
    ['http://127.0.0.1:4173/form.html', 'http://127.0.0.1:4173'],
  ])('%s: the owner confirms the site', (url, origin) => expect(at(url)).toEqual({ mode: 'confirm', origin }));
  it.each([
    ['https://www.linkedin.com/jobs/view/1', 'manual-only'],
    ['https://de.indeed.com/viewjob?jk=1', 'job board'],
    ['https://nl.indeed.com/viewjob?jk=1', 'job board'],
    ['https://www.jobs.ch/de/stellen/1', 'job board'],
    ['https://www.reed.co.uk/jobs/1', 'job board'],
    ['http://careers.example.test/apply', 'not encrypted'],
    ['http://127.0.0.1.example.test/apply', 'not encrypted'],
    ['chrome://extensions', 'Open the application form'],
    [undefined, 'Open the application form'],
  ])('%s: by hand', (url, reason) => expect(at(url)).toMatchObject({ mode: 'manual', reason: expect.stringContaining(reason) }));
});
