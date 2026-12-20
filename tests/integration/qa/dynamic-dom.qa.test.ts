/**
 * Independent QA: stale element references and dynamic DOM updates, beyond
 * tests/unit/snapshot-lifecycle.test.ts (which this does not repeat), plus the
 * #157 acceptance item "no code path clicks, types into or scripts a challenge
 * widget", checked through the real content-side PageController.
 *
 * Synthetic pages only. The challenge widgets are inert markup with the
 * providers' class names; no challenge script is loaded.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { PageController } from '../../../src/browser/content-side/PageController';
import type { ContentRequest, ContentRequestBody, Envelope, PerformResult } from '../../../src/shared/types/messages';
import type { PageSnapshot, ResolvedElement } from '../../../src/shared/types/results';

let pc: PageController;
const req = (r: ContentRequestBody) => pc.handle({ channel: 'bia', ...r } as ContentRequest);
const perform = async (action: unknown) => (await req({ type: 'perform', action, timeoutMs: 2000 } as never)) as Envelope<PerformResult>;
const snapshot = async () => {
  const r = (await req({ type: 'snapshot', options: {} } as never)) as Envelope<PageSnapshot>;
  if (!r.ok) throw new Error('snapshot failed');
  return r.data;
};
const refOf = (s: PageSnapshot, name: string): ResolvedElement => {
  const el = s.elements.find((e) => e.name === name);
  if (!el) throw new Error(`no element named ${name}`);
  return el;
};

beforeEach(() => {
  history.replaceState(null, '', '/qa');
  document.body.innerHTML = '<main id="main"></main>';
  pc = new PageController(document, { settleQuietMs: 10, settleMaxMs: 100 });
});

describe('QA dynamic DOM: references across re-renders', () => {
  it('a sorted table moves the same row node: the click still reaches the row it was issued for', async () => {
    const clicks: string[] = [];
    document.getElementById('main')!.innerHTML = '<table><tbody id="tb"><tr><td>Alpha</td><td><button data-r="alpha">Open Alpha</button></td></tr><tr><td>Beta</td><td><button data-r="beta">Open Beta</button></td></tr></tbody></table>';
    document.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => clicks.push(b.dataset.r!)));
    const ref = refOf(await snapshot(), 'Open Alpha');
    const tb = document.getElementById('tb')!;
    tb.appendChild(tb.firstElementChild!); // re-sort: Alpha now last
    const r = await perform({ type: 'click', target: { ref: ref.ref } });
    expect(r.ok).toBe(true);
    expect(clicks).toEqual(['alpha']);
  });

  it('a control re-rendered inside a dialog that opened meanwhile is not silently re-bound to the dialog copy', async () => {
    const clicks: string[] = [];
    document.getElementById('main')!.innerHTML = '<section aria-label="Toolbar"><button id="t">Delete</button></section>';
    document.getElementById('t')!.addEventListener('click', () => clicks.push('toolbar'));
    const ref = refOf(await snapshot(), 'Delete');
    // The toolbar re-renders away; a confirmation dialog with its own "Delete" appears.
    document.getElementById('main')!.innerHTML = '<div role="dialog" aria-label="Confirm"><button id="d">Delete</button></div>';
    document.getElementById('d')!.addEventListener('click', () => clicks.push('dialog'));
    const r = await perform({ type: 'click', target: { ref: ref.ref } });
    expect(r.ok).toBe(false);
    expect(clicks).toEqual([]);
  });

  it('typing into an input that is re-mounted between snapshot and type does not type into a different field', async () => {
    document.getElementById('main')!.innerHTML = '<form aria-label="Search"><label>Query <input id="q"></label></form>';
    const ref = refOf(await snapshot(), 'Query');
    document.getElementById('main')!.innerHTML = '<form aria-label="Sign in"><label>Query <input id="other" type="text"></label></form>';
    const r = await perform({ type: 'type', target: { ref: ref.ref }, text: 'synthetic' });
    expect((document.getElementById('other') as HTMLInputElement).value).toBe('');
    expect(r.ok).toBe(false);
  });

  it('a node detached during the click (removed by the page right before dispatch) is reported, never retried blindly', async () => {
    const clicks: string[] = [];
    document.getElementById('main')!.innerHTML = '<button id="b">Save draft</button>';
    const b = document.getElementById('b')!;
    b.addEventListener('click', () => clicks.push('save'));
    const ref = refOf(await snapshot(), 'Save draft');
    b.remove();
    const r = await perform({ type: 'click', target: { ref: ref.ref } });
    expect(r.ok).toBe(false);
    expect(clicks).toEqual([]);
  });
});

describe('QA #157: the agent never acts on a challenge widget (content side)', () => {
  // QA-RB-01: on main nothing refuses a control inside a challenge widget. The fix exists in commit 3700e7c
  // (ElementLocator/PageController guard), not on main. Remove `.fails` once it lands.
  it.fails('a checkbox inside a Turnstile-style widget is refused, not clicked', async () => {
    const clicks: string[] = [];
    document.getElementById('main')!.innerHTML = '<div class="cf-turnstile"><label><input type="checkbox" id="cb"> Verify you are human</label></div>';
    document.getElementById('cb')!.addEventListener('click', () => clicks.push('widget'));
    const s = await snapshot();
    const target = s.elements.find((e) => e.role === 'checkbox');
    if (target) await perform({ type: 'click', target: { ref: target.ref } });
    expect(clicks).toEqual([]);
  });

  it.fails('a text box inside an hCaptcha-style widget is never typed into', async () => {
    document.getElementById('main')!.innerHTML = '<div class="h-captcha"><label>Answer <input id="ans"></label></div>';
    const s = await snapshot();
    const target = s.elements.find((e) => e.name === 'Answer');
    if (target) await perform({ type: 'type', target: { ref: target.ref }, text: 'synthetic' });
    expect((document.getElementById('ans') as HTMLInputElement).value).toBe('');
  });
});
