// @vitest-environment jsdom
/** #346: a held page observation answers only while a new scan would say the same. Synthetic page. */
import '../setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageController } from '../../src/browser/content-side/PageController';
import { PageStateObserver } from '../../src/browser/observation/PageStateObserver';
import type { SnapshotOptions } from '../../src/shared/types/messages';
import type { PageSnapshot } from '../../src/shared/types/results';

const $ = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;
const QUERY: SnapshotOptions = { maxElements: 2000, includeHidden: true, reuse: { scope: 'task-a' } };
const USUAL: SnapshotOptions = { maxElements: 500, reuse: { scope: 'task-a' } };

let pc: PageController;
const read = async (options: SnapshotOptions = QUERY): Promise<PageSnapshot> => {
  const r = await pc.handle({ channel: 'bia', type: 'snapshot', options });
  if (!r.ok) throw new Error(r.error.message);
  return r.data as PageSnapshot;
};
const plain = ({ reused: _r, generation: _g, ...s }: PageSnapshot) => JSON.stringify(s);
const scans = () => pc.inspector.scans;
const setBox = (el: Element, top: number, width = 100) => ((el as unknown as { __rect: unknown }).__rect = { left: 0, top, width, height: 20, right: width, bottom: top + 20 });

beforeEach(() => {
  history.replaceState(null, '', '/start');
  document.title = 'Synthetic';
  document.head.innerHTML = '<style id="css">.gone { display: none }</style>';
  document.body.innerHTML = `
    <h2 id="h">Orders</h2>
    <form><label>Name <input id="name" value="Ann"></label><label>Notes <textarea id="notes">a</textarea></label>
    <label>Secret <input id="pw" type="password" value="abc"></label>
    <label><input type="checkbox" id="terms"> Terms</label>
    <select id="plan" aria-label="Plan"><option>Free</option><option>Pro</option></select></form>
    <button id="del">Delete</button><div id="card"><span id="text">Card</span></div><div id="host"></div>`;
  $('host').attachShadow({ mode: 'open' }).innerHTML = '<button id="in">Inside</button>';
  pc = new PageController(document, { settleQuietMs: 5, settleMaxMs: 60 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('reuse', () => {
  it('answers repeated reads of an unchanged page from one scan, with the same content and refs', async () => {
    const a = await read();
    const b = await read();
    const c = await read();
    expect(scans()).toBe(1);
    expect(a.reused).toBeUndefined();
    expect([b.reused, c.reused]).toEqual([true, true]);
    expect(plain(b)).toBe(plain(a));
    expect(plain(await read({ ...QUERY, reuse: undefined }))).toBe(plain(a));
  });

  it('never answers a read that did not ask for it, another task, or another kind of snapshot', async () => {
    await read();
    await read({ maxElements: 2000, includeHidden: true });
    expect(scans()).toBe(2);
    expect((await read({ ...QUERY, reuse: { scope: 'task-b' } })).reused).toBeUndefined();
    expect((await read(USUAL)).reused).toBeUndefined();
    expect(scans()).toBe(4);
  });

  it('forgets the page after a short time', async () => {
    vi.useFakeTimers();
    await read();
    vi.advanceTimersByTime(10_001);
    expect((await read()).reused).toBeUndefined();
  });

  it('holds no value of a password field, and still sees its length change', async () => {
    const a = await read();
    expect(JSON.stringify(a)).not.toContain('abc');
    $('pw').value = 'abcd';
    expect((await read()).elements.find((e) => e.type === 'password')?.valueLength).toBe(4);
  });
});

/** Every change that alters what a scan would report. Those a MutationObserver does not see are marked "unseen". */
const CHANGES: [name: string, change: () => void][] = [
  ['an element added', () => document.body.append(document.createElement('button'))],
  ['an element removed', () => $('del').remove()],
  ['an element replaced by a copy (a rerender)', () => $('del').replaceWith($('del').cloneNode(true))],
  ['an attribute', () => $('del').setAttribute('aria-label', 'Remove')],
  ['text', () => ($('del').firstChild!.nodeValue = 'Remove')],
  ['disabled set by a script', () => ($<HTMLButtonElement>('del').disabled = true)],
  ['a change inside a shadow root', () => ($('host').shadowRoot!.getElementById('in')!.textContent = 'Changed')],
  ['unseen: a shadow root attached later', () => ($('card').attachShadow({ mode: 'open' }).innerHTML = '<button>New</button>')],
  ['unseen: a value set by a script', () => ($('name').value = 'Bob')],
  ['unseen: a textarea value set by a script', () => ($<HTMLTextAreaElement>('notes').value = 'a\nb')],
  ['unseen: checked set by a script', () => ($('terms').checked = true)],
  ['unseen: a selection set by a script', () => ($<HTMLSelectElement>('plan').selectedIndex = 1)],
  ['unseen: a stylesheet rule that hides a control', () => (document.styleSheets[0] as CSSStyleSheet).insertRule('#del { display: none }')],
  ['unseen: a stylesheet rule that makes text a control', () => (document.styleSheets[0] as CSSStyleSheet).insertRule('#card { cursor: pointer }')],
  ['unseen: a control moved by layout or by scrolling a panel', () => setBox($('del'), 5_000)],
  ['unseen: a control that lost its box', () => setBox($('del'), 10, 0)],
  ['unseen: a window resize', () => Object.defineProperty(window, 'innerWidth', { value: window.innerWidth + 1, configurable: true, writable: true })],
  ['unseen: a scroll', () => Object.defineProperty(window, 'scrollY', { value: window.scrollY + 40, configurable: true, writable: true })],
  ['a route change', () => history.pushState(null, '', '/next')],
  ['the title', () => (document.title = 'Other')],
];

describe('invalidation: the next read is a scan of the page as it is', () => {
  for (const [name, change] of CHANGES)
    it(name, async () => {
      const before = await read();
      expect((await read()).reused).toBe(true);
      change();
      const now = await read();
      expect(now.reused).toBeUndefined();
      expect(plain(now)).toBe(plain(await read({ maxElements: 2000, includeHidden: true })));
      // The case would prove nothing if the change did not alter the snapshot.
      expect(plain(now)).not.toBe(plain(before));
    });

  it('a value typed by a person or by our own action', async () => {
    const before = await read();
    const ref = before.elements.find((e) => e.name === 'Name')!.ref;
    const r = await pc.handle({ channel: 'bia', type: 'perform', action: { type: 'type', target: { ref }, text: 'Zoë\u00a0🙂', clear: true }, timeoutMs: 1000 });
    expect(r.ok).toBe(true);
    const now = await read();
    expect(now.reused).toBeUndefined();
    expect(now.elements.find((e) => e.ref === ref)?.value).toBe('Zoë\u00a0🙂');
  });

  it('our own action ends the observation even when the page did not change', async () => {
    const ref = (await read()).elements.find((e) => e.name === 'Delete')!.ref;
    await pc.handle({ channel: 'bia', type: 'perform', action: { type: 'click', target: { ref } }, timeoutMs: 1000 });
    expect((await read()).reused).toBeUndefined();
  });

  it('design mode is never held', async () => {
    (document as { designMode: string }).designMode = 'on';
    await read();
    expect((await read()).reused).toBeUndefined();
    delete (document as { designMode?: string }).designMode;
  });

  it('a virtual list that recycles its rows is read as it is after every scroll', async () => {
    const rows = [0, 1, 2].map((i) => {
      const b = document.createElement('button');
      b.textContent = `Row ${i}`;
      document.body.append(b);
      return b;
    });
    for (let top = 0; top < 30; top += 3) {
      rows.forEach((b, i) => (b.firstChild!.nodeValue = `Row ${top + i}`));
      const seen = (await read()).elements.filter((e) => e.name.startsWith('Row')).map((e) => e.name);
      expect(seen).toEqual([0, 1, 2].map((i) => `Row ${top + i}`));
      expect((await read()).reused).toBe(true);
    }
  });

  it('gives a frame its token again on a reused read: it may hold a new document', async () => {
    const f = document.createElement('iframe');
    document.body.append(f);
    const a = await read();
    const post = vi.spyOn(f.contentWindow!, 'postMessage');
    const b = await read();
    expect(b.reused).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    expect(b.frames[0]!.token).toBe(a.frames[0]!.token);
  });
});

describe('waiting for a change', () => {
  const waiting = async (waitMs = 1_000) => {
    const t0 = performance.now();
    const snap = await read({ ...QUERY, reuse: { scope: 'task-a', waitMs } });
    return { snap, ms: performance.now() - t0 };
  };

  it('ends soon after the page changes and is still, not at the end of the time', async () => {
    await read();
    setTimeout(() => $('del').remove(), 30);
    const { snap, ms } = await waiting();
    expect(snap.elements.some((e) => e.name === 'Delete')).toBe(false);
    expect(ms).toBeLessThan(500);
  });

  it('sees a change that sends no mutation record', async () => {
    await read();
    setTimeout(() => ($('terms').checked = true), 30);
    const { snap, ms } = await waiting();
    expect(snap.elements.find((e) => e.type === 'checkbox')?.checked).toBe(true);
    expect(ms).toBeLessThan(500);
  });

  it('does not read a half-rendered state: a burst of changes is read once it is over', async () => {
    await read();
    for (let i = 1; i <= 5; i++) setTimeout(() => document.body.append(Object.assign(document.createElement('button'), { textContent: 'New' })), i * 20);
    expect((await waiting()).snap.elements.filter((e) => e.name === 'New')).toHaveLength(5);
  });

  it('is bounded on a page that never changes (no new scan) and on one that never stops', async () => {
    await read();
    const still = await waiting(120);
    expect(still.ms).toBeGreaterThanOrEqual(110);
    expect(still.snap.reused).toBe(true);
    const ticker = setInterval(() => $('text').setAttribute('data-t', String(Math.random())), 5);
    const busy = await waiting(200);
    clearInterval(ticker);
    expect(busy.ms).toBeLessThan(600);
    expect(busy.snap.reused).toBeUndefined();
  });
});

it('the wait after an action ends when the page has been quiet for the asked time, without a further step', async () => {
  const h = new PageStateObserver(document).start();
  setTimeout(() => $('del').remove(), 60);
  const t0 = performance.now();
  await h.settle(100, 1_000);
  const ms = performance.now() - t0;
  h.stop();
  expect(ms).toBeGreaterThanOrEqual(150);
  expect(ms).toBeLessThan(260);
});
