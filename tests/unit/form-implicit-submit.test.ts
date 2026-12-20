/**
 * #239: implicit submits on the write side. The policy classes a `check` on an in-form submit button (a toggle
 * written as a <button> without a type) as sensitive, as it does a click; the content side reports a form the page
 * submitted while a select, check or type ran. Synthetic DOM only.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { PageController } from '../../src/browser/content-side/PageController';
import { classifyAction, type PolicyContext } from '../../src/security/policy/SecurityPolicy';
import type { ContentRequest, Envelope, PerformResult } from '../../src/shared/types/messages';
import type { ResolvedElement } from '../../src/shared/types/results';

const base: PolicyContext = { url: 'https://forms.example.test/', initiator: 'agent', mode: 'supervised', domainPolicy: { mode: 'open', allow: [], block: [] } };
const el = (p: Partial<ResolvedElement>): ResolvedElement => ({ ref: 'e1', role: 'switch', name: 'Weekly digest', tag: 'button', editable: false, visible: true, inViewport: true, box: { x: 0, y: 0, width: 1, height: 1 }, ...p });
const check = { type: 'check', target: { ref: 'e1' }, checked: true } as const;

describe('SecurityPolicy: a check that submits a form (#239)', () => {
  it('an in-form <button> without a type (type=submit) is sensitive: "Control submits a form."', () => {
    for (const type of [undefined, 'submit']) {
      const d = classifyAction(check, { ...base, target: el({ inForm: true, ...(type && { type }) }) });
      expect(d).toMatchObject({ level: 'sensitive', requiresApproval: true });
      expect(d.reasons).toContain('Control submits a form.');
    }
  });

  it('sensitive in every mode, autonomous included', () => {
    for (const mode of ['supervised', 'assisted', 'autonomous'] as const) expect(classifyAction(check, { ...base, mode, target: el({ inForm: true, type: 'submit' }) }).requiresApproval).toBe(true);
  });

  it('unchanged for type="button" toggles, toggles outside a form and native checkboxes', () => {
    for (const t of [el({ inForm: true, type: 'button' }), el({ inForm: false, type: 'submit' }), el({ role: 'checkbox', tag: 'input', type: 'checkbox', inForm: true })]) {
      expect(classifyAction(check, { ...base, target: t })).toMatchObject({ level: 'low', requiresApproval: false });
      expect(classifyAction(check, { ...base, mode: 'assisted', target: t }).requiresApproval).toBe(true);
    }
  });
});

describe('PageController: implicit submits are reported (#239)', () => {
  let pc: PageController;
  let submits = 0;
  beforeEach(() => {
    submits = 0;
    document.body.innerHTML = `
      <form id="sort-form"><label for="sort">Sort order</label>
        <select id="sort"><option value="relevance">Relevance</option><option value="newest">Newest</option></select></form>
      <form id="f">
        <button id="digest" role="switch" aria-checked="false">Weekly digest</button>
        <button id="alerts" type="button" role="switch" aria-checked="false">Alerts</button>
        <label for="name">Name</label> <input id="name">
        <label for="plan">Plan</label> <select id="plan"><option value="a">A</option><option value="b">B</option></select>
      </form>`;
    for (const f of document.querySelectorAll('form'))
      f.addEventListener('submit', (e) => {
        e.preventDefault();
        submits++;
      });
    document.getElementById('sort')!.addEventListener('change', () => (document.getElementById('sort-form') as HTMLFormElement).requestSubmit());
    for (const id of ['digest', 'alerts']) document.getElementById(id)!.addEventListener('click', (e) => (e.currentTarget as Element).setAttribute('aria-checked', 'true'));
    pc = new PageController(document, { settleQuietMs: 5, settleMaxMs: 50 });
  });
  const perform = async (action: unknown) => (await pc.handle({ channel: 'bia', type: 'perform', action, timeoutMs: 2000 } as ContentRequest)) as Envelope<PerformResult>;
  const IMPLICIT = /the page submitted a form during .* \(implicit submit\)/;

  it('a select whose change handler submits: verified selection plus the implicit-submit evidence and flag', async () => {
    const r = await perform({ type: 'select', target: { name: 'Sort order' }, value: 'Newest' });
    expect(submits).toBe(1);
    expect(r.ok && r.data.verification.status).toBe('verified');
    expect(r.ok && r.data.verification.evidence.join(' ')).toMatch(IMPLICIT);
    expect(r.ok && (r.data.result as { formSubmitted?: boolean }).formSubmitted).toBe(true);
  });

  it('a check on a submit-type toggle reports the submit it caused', async () => {
    const r = await perform({ type: 'check', target: { role: 'switch', name: 'Weekly digest' }, checked: true });
    expect(submits).toBe(1);
    expect(r.ok && r.data.verification.evidence.join(' ')).toMatch(IMPLICIT);
    expect(r.ok && (r.data.result as { formSubmitted?: boolean }).formSubmitted).toBe(true);
  });

  it('nothing is reported when nothing is submitted (type, select, type="button" toggle)', async () => {
    for (const action of [
      { type: 'type', target: { label: 'Name' }, text: 'Synthetic Person' },
      { type: 'select', target: { name: 'Plan' }, value: 'B' },
      { type: 'check', target: { role: 'switch', name: 'Alerts' }, checked: true },
    ]) {
      const r = await perform(action);
      expect(r.ok && r.data.verification.status, action.type).toBe('verified');
      expect(r.ok && r.data.verification.evidence.join(' ')).not.toMatch(IMPLICIT);
      expect(r.ok && (r.data.result as { formSubmitted?: boolean } | undefined)?.formSubmitted).toBeUndefined();
    }
    expect(submits).toBe(0);
  });

  it('a type whose change handler submits the form is reported', async () => {
    document.getElementById('name')!.addEventListener('change', () => (document.getElementById('f') as HTMLFormElement).requestSubmit());
    const r = await perform({ type: 'type', target: { label: 'Name' }, text: 'Synthetic Person' });
    expect(submits).toBe(1);
    expect(r.ok && r.data.verification.evidence.join(' ')).toMatch(IMPLICIT);
  });
});
