import { beforeEach, describe, expect, it } from 'vitest';
import { PageController } from '../../src/browser/content-side/PageController';
import type { ContentRequest, ContentRequestBody, Envelope, PerformResult } from '../../src/shared/types/messages';

let pc: PageController;

beforeEach(() => {
  document.body.innerHTML = `
    <button id="inc">Increment</button><span id="count">0</span>
    <button id="noop">Does nothing</button>
    <label>Name <input id="name"></label>
    <form id="f"><input id="q" name="q"><button type="submit">Search</button></form>
    <select id="s" aria-label="Country"><option value="ca">Canada</option><option value="fr">France</option></select>
    <label><input id="agree" type="checkbox"> I agree</label>
    <article><h1>Title</h1><p>Body text here.</p></article>`;
  document.getElementById('inc')!.addEventListener('click', () => {
    const c = document.getElementById('count')!;
    c.textContent = String(Number(c.textContent) + 1);
  });
  pc = new PageController(document, { settleQuietMs: 20, settleMaxMs: 200 });
});

const req = (r: ContentRequestBody) => pc.handle({ channel: 'bia', ...r } as ContentRequest);
const perform = async (action: unknown) => (await req({ type: 'perform', action, timeoutMs: 2000 } as never)) as Envelope<PerformResult>;

describe('PageController.perform', () => {
  it('click with DOM reaction is verified', async () => {
    const r = await perform({ type: 'click', target: { role: 'button', name: 'Increment' } });
    expect(r.ok && r.data.verification.status).toBe('verified');
    expect(document.getElementById('count')!.textContent).toBe('1');
  });

  it('click without reaction is reported as no_observable_change, not success-verified', async () => {
    const r = await perform({ type: 'click', target: { name: 'Does nothing' } });
    expect(r.ok && r.data.verification.status).toBe('no_observable_change');
  });

  it('a click that does not wait answers with its time and claims no effect', async () => {
    const before = Date.now();
    const r = await perform({ type: 'click', target: { role: 'button', name: 'Increment' }, noWait: true });
    expect(r.ok && r.data).toMatchObject({ verification: { status: 'not_applicable' }, result: { at: expect.any(Number) } });
    expect((r as { data: { result: { at: number } } }).data.result.at).toBeGreaterThanOrEqual(before);
    expect(document.getElementById('count')!.textContent).toBe('1');
  });

  it('type is verified against the field value', async () => {
    const r = await perform({ type: 'type', target: { label: 'Name' }, text: 'Ada Lovelace' });
    expect(r.ok && r.data.verification.status).toBe('verified');
    expect((document.getElementById('name') as HTMLInputElement).value).toBe('Ada Lovelace');
  });

  it('Enter in a form input submits the form (implicit submission)', async () => {
    let submitted = false;
    document.getElementById('f')!.addEventListener('submit', (e) => {
      e.preventDefault();
      submitted = true;
    });
    const r = await perform({ type: 'type', target: { selector: '#q' }, text: 'shoes', pressEnter: true });
    expect(r.ok).toBe(true);
    expect(submitted).toBe(true);
  });

  it('select and check are verified', async () => {
    const s = await perform({ type: 'select', target: { name: 'Country' }, value: 'France' });
    expect(s.ok && s.data.verification.status).toBe('verified');
    const c = await perform({ type: 'check', target: { role: 'checkbox', name: 'I agree' }, checked: true });
    expect(c.ok && c.data.verification.status).toBe('verified');
    expect((document.getElementById('agree') as HTMLInputElement).checked).toBe(true);
  });

  it('errors are returned as envelopes, never thrown', async () => {
    const r = await perform({ type: 'click', target: { name: 'Missing' } });
    expect(r).toMatchObject({ ok: false, error: { code: 'TARGET_NOT_FOUND' } });
  });
});

describe('PageController reads', () => {
  it('extracts page and element text with truncation', async () => {
    const all = (await req({ type: 'extractText' })) as Envelope<{ text: string; truncated: boolean }>;
    expect(all.ok && all.data.text).toContain('Body text here.');
    const part = (await req({ type: 'extractText', target: { selector: 'article' }, maxLength: 5 })) as Envelope<{ text: string; truncated: boolean }>;
    expect(part.ok && part.data).toEqual({ text: 'Title', truncated: true });
  });

  it('waitFor text resolves when it appears and times out otherwise', async () => {
    setTimeout(() => document.body.append('Loaded!'), 50);
    const ok = await req({ type: 'waitFor', condition: { kind: 'text', text: 'loaded!' }, timeoutMs: 1000 });
    expect(ok.ok).toBe(true);
    const late = await req({ type: 'waitFor', condition: { kind: 'selector', selector: '#never' }, timeoutMs: 150 });
    expect(late).toMatchObject({ ok: false, error: { code: 'TIMEOUT', retryable: true } });
  });

  it('ping returns page info with a document id', async () => {
    const r = (await req({ type: 'ping' })) as Envelope<{ documentId: string }>;
    expect(r.ok && r.data.documentId).toMatch(/\w+-\w+/);
  });
});
