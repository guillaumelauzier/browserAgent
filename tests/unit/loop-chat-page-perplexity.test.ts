/**
 * ChatPage on synthetic Perplexity threads (Milestone 03, #33): semantic
 * "Ask a follow-up" composer, sources, mode and model as evidence, related
 * questions never pressed, stopped answers, and the one confirmation action
 * (`confirm`): only the single affirmative button inside the detected
 * confirmation container, only for the exact request that was checked.
 * Synthetic markup approximating the public UI; not live-verified.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChatPage } from '../../src/browser/content-side/chat/ChatPage';
import { confirmationCard, pplxAnswerPage, stoppedAnswer } from '../fixtures/perplexitySynthetic';

let clicks: string[];
const record = (e: Event) => clicks.push(((e.target as HTMLElement).textContent ?? '').trim());

describe('ChatPage: synthetic Perplexity thread', () => {
  let page: ChatPage;
  beforeEach(() => {
    clicks = [];
    page = new ChatPage(document, { submitConfirmMs: 300 });
    document.addEventListener('click', record, true);
  });
  afterEach(() => document.removeEventListener('click', record, true));

  it('finds the "Ask a follow-up" composer by its accessible name (textarea and contenteditable)', () => {
    document.body.innerHTML = pplxAnswerPage();
    expect(page.inspect('perplexity').composer.found).toBe(true);
    document.body.innerHTML = pplxAnswerPage({ contentEditable: true });
    const ins = page.inspect('perplexity');
    expect(ins.composer.found).toBe(true);
    expect(ins.canSend).toBe(true);
  });

  it('finds the accessible editor across a nested form and waits for its delayed posted bubble', async () => {
    document.body.innerHTML = `<main><div data-testid="user-query">Earlier question</div><div data-testid="answer">Earlier answer</div>
      <div data-testid="follow-up-composer"><label id="editor-name">Ask a follow-up</label>
        <form><div role="textbox" contenteditable="true" aria-labelledby="editor-name"></div></form>
        <button type="button" data-testid="submit-button">Send</button>
      </div></main>`;
    const button = document.querySelector('button')!;
    button.addEventListener('click', () => setTimeout(() => {
      button.closest('[data-testid="follow-up-composer"]')!.insertAdjacentHTML('beforebegin', '<div data-testid="user-query">Full prompt</div>');
    }, 40));
    expect(page.inspect('perplexity')).toMatchObject({ composer: { found: true }, canSend: true });
    expect((await page.insert('perplexity', 'Full prompt')).verified).toBe(true);
    expect(await page.submit('perplexity', 'Full prompt')).toMatchObject({ sent: 'verified', userCount: 2 });
    expect(clicks).toEqual(['Send']);
  });

  it('holds a verification dialog over an existing conversation and checks the actual page after the owner clears it', async () => {
    document.body.innerHTML = pplxAnswerPage();
    document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-labelledby="verify-heading"><h2 id="verify-heading">Verify you are human</h2><button>Continue</button></div>');
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(page.inspect('perplexity').blocker?.kind).toBe('captcha');
    await expect(page.insert('perplexity', 'Full prompt')).rejects.toThrow(/Human verification/);
    expect(clicks).toEqual([]);
    dialog.remove();
    expect((await page.insert('perplexity', 'Full prompt')).verified).toBe(true);
    expect(clicks).toEqual([]);
  });

  it('reads sources (https only), related questions, mode and model of the latest answer as evidence', () => {
    document.body.innerHTML = pplxAnswerPage({ mode: 'Labs', model: 'Synthetic Model B' });
    const ins = page.inspect('perplexity');
    expect(ins.sources).toEqual([
      { href: 'https://src.example.test/one', title: 'Synthetic source one' },
      { href: 'https://src.example.test/two', title: 'Synthetic source two' },
    ]);
    expect(ins.suggestions).toEqual(['Synthetic related A', 'Synthetic related B']);
    expect(ins.modeLabel).toBe('Labs');
    expect(ins.modelLabel).toBe('Synthetic Model B');
    expect(ins.confirmation).toBeUndefined();
    expect(clicks).toEqual([]);
  });

  it('reports a stopped answer', () => {
    document.body.innerHTML = pplxAnswerPage({ latest: stoppedAnswer });
    expect(page.inspect('perplexity').interrupted).toBe('You stopped this response');
  });

  it('reads the confirmation card of the latest answer as a button-level request (not the older one)', () => {
    document.body.innerHTML = pplxAnswerPage({ latest: confirmationCard() });
    const c = page.inspect('perplexity').confirmation;
    expect(c).toMatchObject({ options: ['Yes', 'No'], via: 'buttons' });
    expect(c?.text).toMatch(/SYN-001-A1-Report/);
  });

  it('confirm presses only "Yes" inside the container, and reports answered once the card is gone', async () => {
    document.body.innerHTML = pplxAnswerPage({ latest: confirmationCard() });
    const text = page.inspect('perplexity').confirmation!.text;
    const card = document.querySelector('[data-testid="action-confirmation"]')!;
    card.querySelector('button')!.addEventListener('click', () => card.remove());
    const r = await page.confirm('perplexity', text);
    expect(r).toEqual({ outcome: 'answered', option: 'Yes' });
    expect(clicks).toEqual(['Yes']);
  });

  it('confirm reports unclear when the card stays after the press (never presses twice)', async () => {
    document.body.innerHTML = pplxAnswerPage({ latest: confirmationCard() });
    const text = page.inspect('perplexity').confirmation!.text;
    const r = await page.confirm('perplexity', text);
    expect(r.outcome).toBe('unclear');
    expect(clicks).toEqual(['Yes']);
  });

  it('confirm refuses (presses nothing) when the request changed since it was checked', async () => {
    document.body.innerHTML = pplxAnswerPage({ latest: confirmationCard() });
    const r = await page.confirm('perplexity', 'Shall I create the Google Doc "SOMETHING ELSE"?');
    expect(r.outcome).toBe('refused');
    expect(clicks).toEqual([]);
  });

  it.each([
    ['<div class="h-captcha">Synthetic verification</div>', /Human verification/],
    ['<button data-testid="login-button">Log in</button>', /signed out/],
  ])('leaves a provider confirmation untouched if human attention is now required', async (markup, reason) => {
    document.body.innerHTML = pplxAnswerPage({ latest: confirmationCard() });
    const text = page.inspect('perplexity').confirmation!.text;
    document.body.insertAdjacentHTML('beforeend', markup);
    const result = await page.confirm('perplexity', text);
    expect(result).toMatchObject({ outcome: 'refused', reason: expect.stringMatching(reason) });
    expect(clicks).toEqual([]);
  });

  it.each([
    ['two affirmative buttons', '<button>Yes</button><button>Create</button><button>No</button>', /Several affirmative/],
    ['no affirmative button', '<button>Cancel</button><button>Not now</button>', /page no longer shows|No affirmative/],
    ['a disabled Yes', '<button disabled>Yes</button><button>No</button>', /disabled|page no longer shows/],
  ])('confirm refuses with %s', async (_n, buttons, why) => {
    document.body.innerHTML = pplxAnswerPage({ latest: confirmationCard(undefined, buttons) });
    const text = page.inspect('perplexity').confirmation?.text ?? 'Shall I create';
    const r = await page.confirm('perplexity', text);
    expect(r.outcome).toBe('refused');
    expect(r.reason).toMatch(why);
    expect(clicks).toEqual([]);
  });

  it('confirm never answers a plain-text request (nothing is typed or pressed)', async () => {
    document.body.innerHTML = pplxAnswerPage({
      latest: `<div id="markdown-content-1"><div class="prose">Findings.

Shall I create the Google Doc "SYN-001-A1-Report" in the folder "Synthetic"? (yes/no)</div></div>`,
    });
    const c = page.inspect('perplexity').confirmation!;
    expect(c.via).toBe('text');
    const r = await page.confirm('perplexity', c.text);
    expect(r.outcome).toBe('refused');
    expect(clicks).toEqual([]);
    expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('');
  });
});
