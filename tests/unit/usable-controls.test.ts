import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PageController } from '../../src/browser/content-side/PageController';
import { unusableReason } from '../../src/browser/dom/reachability';
import { ActivityWatch, placeOf } from '../../src/browser/observation/ActivityWatch';
import type { PageAction } from '../../src/shared/types/actions';

/** #540: only what a person could use is used, and only a lasting result counts. Layout and dialogs are covered in Chromium (agent-benchmark.spec.ts). */
const rect = (left: number, top: number, width = 100, height = 20) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
const place = (el: Element, r: DOMRect) => {
  el.getBoundingClientRect = () => r;
  el.getClientRects = () => [r] as unknown as DOMRectList;
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const $ = (s: string) => document.querySelector(s)!;

let pc: PageController;
const run = (action: PageAction) => pc.handle({ channel: 'bia', type: 'perform', action, timeoutMs: 5_000 }) as Promise<{ ok: boolean; data?: { verification: { status: string; evidence: string[] } }; error?: { code: string; message: string } }>;

beforeEach(() => {
  document.body.innerHTML = '';
  pc = new PageController(document, { settleQuietMs: 20, settleMaxMs: 200, valueSettleMs: 40 });
});
afterEach(() => {
  Reflect.deleteProperty(document, 'elementFromPoint');
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
});

describe('unusableReason', () => {
  it('sees inert around a shadow root', () => {
    document.body.innerHTML = '<div inert><x-a></x-a></div>';
    $('x-a').attachShadow({ mode: 'open' }).innerHTML = '<button>Go</button>';
    expect(unusableReason($('x-a').shadowRoot!.querySelector('button')!)).toContain('inert');
  });

  it('a control before or above the page cannot be reached; one that is only scrolled away can', () => {
    document.body.innerHTML = '<button>A</button><div id="l" style="overflow:auto"><button id="row">B</button></div>';
    place($('button'), rect(-9999, 10));
    expect(unusableReason($('button'))).toContain('outside the page');
    expect(unusableReason($('button'), { offPage: false })).toBeUndefined();
    place($('button'), rect(10, -500));
    expect(unusableReason($('button'))).toContain('outside the page');
    Object.defineProperty(window, 'scrollY', { value: 600, configurable: true });
    expect(unusableReason($('button'))).toBeUndefined();
    // A row above the start of a list that scrolls.
    place($('#row'), rect(10, -5_000));
    Object.defineProperty($('#l'), 'scrollHeight', { value: 9_000 });
    expect(unusableReason($('#row'))).toBeUndefined();
  });
});

describe('a click has to reach the control', () => {
  it('is refused when the page answers with what is around the control', async () => {
    document.body.innerHTML = '<div id="around"><button>Upgrade</button></div>';
    let clicks = 0;
    $('button').addEventListener('click', () => clicks++);
    place($('button'), rect(10, 10));
    document.elementFromPoint = () => $('#around');
    const r = await run({ type: 'click', target: { role: 'button', name: 'Upgrade' } });
    expect(r.error).toMatchObject({ code: 'TARGET_NOT_INTERACTABLE' });
    expect(r.error!.message).toContain('does not take clicks');
    expect(clicks).toBe(0);
  });

  it('uses another point of the control when its first box is not where it is drawn', async () => {
    document.body.innerHTML = '<div id="around"><a href="#x">Read <b>more</b></a></div>';
    place($('a'), rect(10, 10));
    place($('b'), rect(10, 200));
    document.elementFromPoint = (_x, y) => (y > 150 ? $('b') : $('#around'));
    let at = 0;
    $('a').addEventListener('mousedown', (e) => (at = (e as MouseEvent).clientY));
    expect((await run({ type: 'click', target: { role: 'link', name: 'Read more' } })).ok).toBe(true);
    expect(at).toBe(210);
  });
});

describe('only a lasting result is verified', () => {
  it('a value, a choice and a tick that the page takes back', async () => {
    document.body.innerHTML = '<label>Budget <input id="f" value="10"></label><label>City <select id="s"><option>Rome</option><option>Oslo</option></select></label><label><input id="c" type="checkbox">News</label>';
    const later = (fn: () => void) => () => void setTimeout(fn, 15);
    $('#f').addEventListener('input', later(() => (($('#f') as HTMLInputElement).value = '10')));
    $('#s').addEventListener('change', later(() => (($('#s') as HTMLSelectElement).value = 'Rome')));
    $('#c').addEventListener('change', later(() => (($('#c') as HTMLInputElement).checked = false)));
    for (const a of [{ type: 'type', target: { label: 'Budget' }, text: '900' }, { type: 'select', target: { label: 'City' }, value: 'Oslo' }, { type: 'check', target: { role: 'checkbox', name: 'News' }, checked: true }] as PageAction[]) {
      expect((await run(a)).data?.verification.status, a.type).toBe('failed');
    }
  });

  it('a choice the page undoes at once is not compared with itself', async () => {
    document.body.innerHTML = '<label>City <select id="s"><option>Rome</option><option>Oslo</option></select></label>';
    $('#s').addEventListener('change', () => (($('#s') as HTMLSelectElement).value = 'Rome'));
    expect((await run({ type: 'select', target: { label: 'City' }, value: 'Oslo' })).data?.verification.status).toBe('failed');
  });

  it('a slow clock does not prove a click: the page was watched while nothing was done', async () => {
    document.body.innerHTML = '<p class="clock">0</p><button>Dead</button><button id="ok">Save</button><div id="toast"></div>';
    $('#ok').addEventListener('click', () => ($('#toast').innerHTML = '<p>Saved</p>'));
    let n = 0;
    const clock = setInterval(() => ($('.clock').textContent = String(++n)), 110);
    try {
      await pc.handle({ channel: 'bia', type: 'snapshot', options: {} });
      await wait(480);
      // Long enough for the clock to change once, short enough for the page to be called quiet.
      const slow = new PageController(document, { settleQuietMs: 105, settleMaxMs: 110 });
      (slow as unknown as { activity: unknown }).activity = (pc as unknown as { activity: unknown }).activity;
      pc = slow;
      const dead = (await run({ type: 'click', target: { role: 'button', name: 'Dead' } })).data!.verification;
      expect(dead.status).toBe('no_observable_change');
      expect((await run({ type: 'click', target: { role: 'button', name: 'Save' } })).data!.verification.status).toBe('verified');
    } finally {
      clearInterval(clock);
    }
  });
});

describe('ActivityWatch', () => {
  it('learns what changes again and again, not what changed once, and ends by itself', async () => {
    document.body.innerHTML = '<ul class="feed"></ul><div class="once"></div>';
    const w = new ActivityWatch(document);
    w.start();
    $('.once').textContent = 'loaded';
    for (let i = 0; i < 4; i++) {
      $('.feed').append(document.createElement('li'));
      await wait(110);
    }
    w.stop();
    expect([...w.habits()]).toEqual([placeOf($('.feed'))]);
  });
});
