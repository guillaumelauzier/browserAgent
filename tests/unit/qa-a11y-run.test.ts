import { describe, expect, it, vi } from 'vitest';
import { answerManual, manualTasks } from '@/qa/a11y/checklist';
import { A11Y_SCRIPT_FILE, chromeA11yPort } from '@/qa/a11y/chromePort';
import { runKeyboardChecks, sameRing, type Key, type KeyboardDriver } from '@/qa/a11y/keyboard';
import { runA11yScan, summarize, type A11yPagePort } from '@/qa/a11y/run';
import type { FocusProbe, PageScan } from '@/qa/a11y/types';
import type { QaScope } from '@/qa/types';

const URL1 = 'https://example.test/page';
const allow: QaScope = { check: async () => ({ ok: true }) };
const domainAllowed = async () => true;
const present = { images: true, forms: true, dialogs: true, media: false, live: false };
const pageScan = (over: Partial<PageScan> = {}): PageScan => ({
  url: URL1, viewport: { width: 1000, height: 800, dpr: 1 }, colorScheme: 'light', reducedMotion: false, notApplicable: [], present,
  results: [{ checkId: 'a11y.name.control', outcome: 'pass', method: 'programmatic', message: 'ok', observedAt: 1 }],
  focus: { stops: [], caveats: [] }, ...over,
});

function pagePort(over: Partial<A11yPagePort> = {}) {
  return { url: vi.fn(async () => URL1), frames: vi.fn(async () => [{ selector: '#in', url: 'https://example.test/in', readable: true }, { selector: '#x', url: 'https://example.com/x', readable: false }]), scan: vi.fn(async () => pageScan()), ...over };
}

describe('runA11yScan', () => {
  it('asks the scope before reading, and reads only the frames it allows', async () => {
    const asked: string[] = [];
    const page = pagePort();
    const scope: QaScope = { check: async ({ url, action }) => (asked.push(`${action} ${url}`), url.endsWith('/in') ? { ok: false, code: 'PATH', reason: 'outside' } : { ok: true }) };
    await runA11yScan({ tabId: 1 }, { domainAllowed, scope, page, now: () => 5 });
    expect(asked).toEqual([`observe ${URL1}`, 'observe https://example.test/in']);
    expect(page.scan).toHaveBeenCalledWith(1, { frames: [], expectUrl: URL1 });
  });

  it('gives the scope the whole address, so an excluded #/ route is seen, but reports it without query and fragment', async () => {
    const full = `${URL1}?token=private#/admin`;
    const page = pagePort({ url: vi.fn(async () => full) });
    const scope: QaScope = { check: async ({ url }) => (url.includes('#/admin') ? { ok: false, code: 'PATH', reason: 'excluded' } : { ok: true }) };
    const r = await runA11yScan({ tabId: 1 }, { domainAllowed, scope, page, now: () => 5 });
    expect(page.frames).not.toHaveBeenCalled();
    expect(r.environment.url).toBe(URL1);
    expect(JSON.stringify(r)).not.toMatch(/private|admin/);
  });

  it('a refused page is not touched and is untested, not passed', async () => {
    const page = pagePort();
    const r = await runA11yScan({ tabId: 1 }, { domainAllowed, scope: { check: async () => ({ ok: false, code: 'ORIGIN', reason: 'not in the project' }) }, page, now: () => 5 });
    expect(page.frames).not.toHaveBeenCalled();
    expect(page.scan).not.toHaveBeenCalled();
    expect(r.summary.counts).toEqual({ pass: 0, fail: 0, uncertain: 0, untested: 1 });
    expect(r.results[0]!.message).toContain('ORIGIN');
  });

  it('the owner\'s domain policy counts besides the scope, for the page and for each frame', async () => {
    const page = pagePort();
    const r = await runA11yScan({ tabId: 1 }, { domainAllowed: async (u) => u !== URL1, scope: allow, page, now: () => 5 });
    expect(page.frames).not.toHaveBeenCalled();
    expect(r.results.map((x) => x.outcome)).toEqual(['untested']);
    await runA11yScan({ tabId: 1 }, { domainAllowed: async (u) => u === URL1, scope: allow, page, now: () => 5 });
    expect(page.scan).toHaveBeenCalledWith(1, { frames: [], expectUrl: URL1 });
  });

  it.each([
    ['a browser page', pagePort({ url: vi.fn(async () => 'chrome://settings/') })],
    ['a page that moved', pagePort({ scan: vi.fn(async () => ({ moved: 'https://example.com/' })) })],
    ['a page that cannot be read', pagePort({ frames: vi.fn(async () => { throw new Error('Cannot access contents'); }) })],
  ])('%s gives no pass', async (_what, page) => {
    const r = await runA11yScan({ tabId: 1 }, { domainAllowed, scope: allow, page, now: () => 5 });
    expect(r.results.map((x) => x.outcome)).toEqual(['untested']);
  });

  it('a cancel during the scan drops its results', async () => {
    const stop = new AbortController();
    const page = pagePort({ scan: vi.fn(async () => (stop.abort(), pageScan())) });
    const r = await runA11yScan({ tabId: 1 }, { domainAllowed, scope: allow, page, now: () => 5, signal: stop.signal });
    expect(r.results.map((x) => x.outcome)).toEqual(['untested']);
  });

  it('always says that keys were not pressed, what is open, and that it is no statement of conformance', async () => {
    const r = await runA11yScan({ tabId: 1 }, { domainAllowed, scope: allow, page: pagePort(), now: () => 5 });
    expect(r.results.find((x) => x.checkId === 'a11y.coverage.keyboard')).toMatchObject({ outcome: 'untested' });
    expect(r.focusOrder.source).toBe('computed');
    expect(r.summary.notCovered.length).toBeGreaterThan(5);
    expect(r.summary.statement).toMatch(/not a statement that the page conforms/);
    expect(r.manual.some((t) => t.screenReader)).toBe(true);
    // Even a page without a single finding.
    expect(summarize([], []).notCovered.length).toBeGreaterThan(0);
  });
});

describe('manual tasks', () => {
  it('follow what the page contains, and only an answer closes one', () => {
    const tasks = manualTasks(present);
    expect(tasks.map((t) => t.id)).toContain('manual.reader.dialog');
    expect(tasks.map((t) => t.id)).not.toContain('manual.media');
    const open = summarize([], tasks).manualOpen;
    const answer = answerManual(tasks[0]!, { outcome: 'fail', note: 'Order is wrong' }, 9);
    expect(answer).toMatchObject({ method: 'manual', outcome: 'fail', actual: 'Order is wrong', criterion: tasks[0]!.criterion });
    expect(summarize([answer], tasks)).toMatchObject({ manualOpen: open - 1, counts: { fail: 1 } });
  });
});

describe('chromeA11yPort', () => {
  it('injects the script before the first read and again when the page has none', async () => {
    const log: string[] = [];
    let installed = false;
    const port = chromeA11yPort({
      tabUrl: async () => `${URL1}?token=private#x`,
      inject: async (_t, f) => { log.push(`inject ${f}`); installed = true; },
      call: async (_t, m) => (log.push(m), installed ? (m === 'frames' ? [] : pageScan()) : null),
    });
    expect(await port.url(1)).toBe(`${URL1}?token=private#x`);
    await port.frames(1);
    installed = false;
    await port.scan(1, { frames: [] });
    expect(log).toEqual([`inject ${A11Y_SCRIPT_FILE}`, 'frames', 'scan', `inject ${A11Y_SCRIPT_FILE}`, 'scan']);
  });
});

/** A page of buttons in a ring; `next` decides where a key goes. */
function fakeDriver(names: string[], next?: (key: Key, at: string | null) => string | null | undefined, look: (sel: string, focused: boolean) => string = (s, f) => `${s}${f}`) {
  let at: string | null = null;
  const pressed: Key[] = [];
  const probe = (s: string): FocusProbe => ({ selector: s, role: 'button', style: [`${at === s}`], obscured: 'no', invalid: false, opaqueFrame: false });
  const driver: KeyboardDriver = {
    url: async () => URL1,
    reset: async () => { at = null; },
    press: async (key) => {
      pressed.push(key);
      const custom = next?.(key, at);
      if (custom !== undefined) { at = custom; return; }
      if (key !== 'Tab' && key !== 'Shift+Tab') return;
      const i = at === null ? (key === 'Tab' ? -1 : names.length) : names.indexOf(at);
      at = names[i + (key === 'Tab' ? 1 : -1)] ?? null;
    },
    scan: async () => pageScan({ focus: { stops: names.map((selector) => ({ selector, tabIndex: 0 })), caveats: [] } }),
    active: async () => (at === null ? null : probe(at)),
    state: async (s) => ({ exists: true, visible: true, hasFocus: at === s, containsFocus: at === s, focusAfter: false, invalid: false }),
    styleOf: async (s) => [`${at === s}`],
    appearance: async (s) => look(s, at === s),
  };
  return { driver, pressed };
}
const runKeys = (driver: KeyboardDriver, scope: QaScope = allow, signal?: AbortSignal) => runKeyboardChecks({}, { driver, scope, now: () => 1, sleep: async () => {}, ...(signal && { signal }) });
const outcomes = (r: { results: { checkId: string; outcome: string }[] }, id: string) => r.results.filter((x) => x.checkId === id).map((x) => x.outcome);

describe('runKeyboardChecks', () => {
  it('records the order forward and backward', async () => {
    const r = await runKeys(fakeDriver(['a', 'b', 'c']).driver);
    expect(r.tested.forward.map((s) => s.selector)).toEqual(['a', 'b', 'c']);
    expect(r.tested.backward.map((s) => s.selector)).toEqual(['c', 'b', 'a']);
    expect(outcomes(r, 'a11y.keyboard.trap')).toEqual(['pass']);
    const visible = r.results.filter((x) => x.checkId === 'a11y.keyboard.focus-visible');
    expect(visible.map((x) => [x.outcome, x.elements!.map((e) => e.selector)])).toEqual([['pass', ['a', 'b', 'c']]]);
  });

  it('a style that changes no pixel is no visible focus; pixels without a style are a doubt; moving content proves nothing', async () => {
    let tick = 0;
    const f = fakeDriver(['a', 'b', 'c', 'd'], undefined, (s, on) => (s === 'a' ? 'same' : s === 'c' ? `${tick++}` : `${on}`));
    // d looks different on the screen, but its styles are the same as before.
    const r = await runKeys({ ...f.driver, styleOf: async (s) => [`${s === 'd'}`] });
    const of = (s: string) => r.results.filter((x) => x.checkId === 'a11y.keyboard.focus-visible' && x.elements!.some((e) => e.selector === s)).map((x) => x.outcome);
    expect([of('a'), of('b'), of('c'), of('d')]).toEqual([['fail'], ['pass'], ['uncertain'], ['uncertain']]);
  });

  const trapped = (exit?: Key) => {
    let open = false;
    return fakeDriver(['a', 'b', 'c', 'd'], (key, at) => {
      if (key === exit) { open = true; if (key === 'Escape') return undefined; }
      if (open || (at !== 'b' && at !== 'c')) return undefined;
      return key === 'Tab' || key === 'Shift+Tab' ? (at === 'b' ? 'c' : 'b') : undefined;
    });
  };
  it('a trap fails only when no key leaves it', async () => {
    const r = await runKeys(trapped().driver);
    expect(r.results.find((x) => x.checkId === 'a11y.keyboard.trap')).toMatchObject({ outcome: 'fail', criterion: 'WCAG 2.2 SC 2.1.2', actual: 'never reached: d' });
    expect(outcomes(await runKeys(trapped('Escape').driver), 'a11y.keyboard.trap')).toEqual(['uncertain']);
    expect(outcomes(await runKeys(trapped('Shift+Tab').driver), 'a11y.keyboard.trap')).toEqual(['uncertain']);
  });

  it('several Tab stops inside one element are not a trap, but an element that keeps every Tab is', async () => {
    let part = 0;
    const date = fakeDriver(['a', 'date', 'z'], (key, at) => (at === 'date' && key.endsWith('Tab') && part++ % 4 < 3 ? 'date' : undefined));
    expect(outcomes(await runKeys(date.driver), 'a11y.keyboard.trap')).toEqual(['pass']);
    const greedy = fakeDriver(['a', 'editor', 'z'], (key, at) => (at === 'editor' && key.endsWith('Tab') ? 'editor' : undefined));
    expect(outcomes(await runKeys(greedy.driver), 'a11y.keyboard.trap')).toEqual(['fail']);
  });

  /** A dialog that keeps the focus; `next` says where Tab goes inside it. */
  const dialog = async (inside: string[], next = (at: string, step: number) => inside[(inside.indexOf(at) + step + inside.length) % inside.length]!) => {
    let open = false;
    const f = fakeDriver(['opener'], (key, at) => {
      if (key === 'Escape') { open = false; return 'opener'; }
      if (at === 'opener' && (key === 'Enter' || key === 'Space')) { open = true; return inside[0]!; }
      return open && at !== null && key.endsWith('Tab') ? next(at, key === 'Tab' ? 1 : -1) : undefined;
    });
    const driver: KeyboardDriver = {
      ...f.driver,
      reset: async () => { open = false; await f.driver.reset(); },
      state: async (s) => (s === 'box' ? { exists: true, visible: open, hasFocus: false, containsFocus: open && inside.includes((await f.driver.active())?.selector ?? ''), focusAfter: false, invalid: false } : f.driver.state(s)),
    };
    const r = await runKeyboardChecks({ overlays: [{ kind: 'dialog', opener: 'opener', overlay: 'box' }] }, { driver, scope: allow, now: () => 1, sleep: async () => {} });
    return r.results.find((x) => x.checkId === 'a11y.keyboard.overlay-focus')!.outcome;
  };
  it('a dialog keeps the focus on its only control or around several; a control that holds Tab halfway proves nothing', async () => {
    expect(await dialog(['close'])).toBe('pass');
    expect(await dialog(['close', 'ok'])).toBe('pass');
    expect(await dialog(['close', 'editor', 'ok'], (at) => (at === 'close' ? 'editor' : at))).toBe('untested');
  });

  it('asks the scope before every key; a refusal or a cancel stops at once and is untested', async () => {
    const f = fakeDriver(['a', 'b', 'c']);
    let left = 2;
    const r = await runKeys(f.driver, { check: async ({ action }) => (action === 'interact' && left-- <= 0 ? { ok: false, code: 'BUDGET', reason: 'spent' } : { ok: true }) });
    expect(f.pressed).toEqual(['Tab', 'Tab']);
    expect(outcomes(r, 'a11y.coverage.keyboard')).toEqual(['untested']);
    expect(outcomes(r, 'a11y.keyboard.trap')).toEqual([]);

    const g = fakeDriver(['a', 'b']);
    const stop = new AbortController();
    await runKeys(g.driver, { check: async ({ action }) => { if (action === 'interact') stop.abort(); return { ok: true }; } }, stop.signal);
    expect(g.pressed).toEqual([]);
  });

  it('stops when a key takes the page elsewhere', async () => {
    const f = fakeDriver(['a', 'b']);
    let url = URL1;
    const driver = { ...f.driver, url: async () => url, press: async (k: Key) => { await f.driver.press(k); url = 'https://example.com/elsewhere'; } };
    const r = await runKeys(driver);
    expect(f.pressed).toEqual(['Tab']);
    expect(r.results.find((x) => x.outcome === 'untested')!.message).toContain('another address');
  });

  it('sameRing accepts a rotation, not another order', () => {
    expect(sameRing(['b', 'c', 'a'], ['a', 'b', 'c'])).toBe(true);
    expect(sameRing(['c', 'b', 'a'], ['a', 'b', 'c'])).toBe(false);
  });
});
