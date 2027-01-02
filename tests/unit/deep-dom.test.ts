import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderContext } from '../../src/agent/context/ContextManager';
import { PageController } from '../../src/browser/content-side/PageController';
import { accessibleName } from '../../src/browser/dom/accessibility';
import { detectChallenge, inChallengeWidget } from '../../src/browser/dom/challenge';
import { queryAllDeep, renderedTextOf } from '../../src/browser/dom/deepDom';
import type { PageAction } from '../../src/shared/types/actions';
import type { PageSnapshot, ResolvedElement } from '../../src/shared/types/results';

/** #540: web components, and controls that only their row sets apart. Rendering is covered in Chromium (agent-benchmark.spec.ts). */
const $ = (s: string) => document.querySelector(s)!;
const shadow = (el: Element, html: string, mode: ShadowRootMode = 'open') => {
  const r = el.attachShadow({ mode });
  r.innerHTML = html;
  return r;
};
let pc: PageController;
type Reply = { ok: boolean; data?: unknown; error?: { code: string; details?: { candidates?: ResolvedElement[] } } };
const send = (r: object) => pc.handle({ channel: 'bia', ...r } as never) as Promise<Reply>;
const run = (action: PageAction) => send({ type: 'perform', action, timeoutMs: 2_000 });
const read = async () => (await send({ type: 'snapshot', options: {} })).data as PageSnapshot;

beforeEach(() => {
  document.body.innerHTML = '';
  pc = new PageController(document, { settleQuietMs: 10, settleMaxMs: 60, valueSettleMs: 10 });
});
afterEach(() => void (document.body.innerHTML = ''));

describe('web components', () => {
  it('a button named through a slot has the name given from outside, or the fallback', () => {
    document.body.innerHTML = '<x-b>Save draft</x-b><x-c></x-c>';
    const b = shadow($('x-b'), '<button><slot>Unnamed</slot></button>');
    const c = shadow($('x-c'), '<button><slot>Fallback</slot></button>');
    expect(accessibleName(b.querySelector('button')!)).toBe('Save draft');
    expect(accessibleName(c.querySelector('button')!)).toBe('Fallback');
  });

  it('text and selectors reach into open roots, nested ones too, and never into closed ones', () => {
    document.body.innerHTML = '<p>Plans</p><x-a></x-a><x-z></x-z>';
    const a = shadow($('x-a'), '<style>.p{color:red}</style><p class="p">Team plan</p><p hidden>Secret</p><x-in></x-in>');
    shadow(a.querySelector('x-in')!, '<p class="p">Renews in May</p>');
    shadow($('x-z'), '<p class="p">Closed</p>', 'closed');
    const text = renderedTextOf(document.body);
    expect(text).toMatch(/Plans[\s\S]*Team plan[\s\S]*Renews in May/);
    expect(text).not.toMatch(/color|Secret|Closed/);
    expect(queryAllDeep(document, '.p').map((e) => e.textContent)).toEqual(['Team plan', 'Renews in May']);
  });

  it('a wait and a key without a target work inside a component', async () => {
    document.body.innerHTML = '<x-a></x-a>';
    const r = shadow($('x-a'), '<input><p></p>');
    r.querySelector('input')!.addEventListener('keydown', (e) => (r.querySelector('p')!.textContent = `pressed ${(e as KeyboardEvent).key}`));
    r.querySelector('input')!.focus();
    await run({ type: 'pressKey', key: 'ArrowDown' });
    expect((await run({ type: 'waitFor', condition: { text: 'pressed arrowdown' }, timeoutMs: 500 } as unknown as PageAction)).ok).toBe(true);
  });

  it('a human-verification widget is found in a component and protected as one', () => {
    document.body.innerHTML = '<x-login></x-login><div class="cf-turnstile"></div>';
    const inner = shadow($('.cf-turnstile'), '<input type="checkbox">').querySelector('input')!;
    expect(inChallengeWidget(inner)).toBe(true);
    $('.cf-turnstile').remove();
    expect(detectChallenge(document)).toBeUndefined();
    shadow($('x-login'), '<div class="h-captcha"><button>Verify</button></div>');
    expect(detectChallenge(document)).toMatchObject({ kind: 'hcaptcha', blocking: true });
    expect(inChallengeWidget($('x-login').shadowRoot!.querySelector('button')!)).toBe(true);
  });
});

describe('equal controls', () => {
  const table = '<table><tr><td>Invoice 101</td><td><button>Open</button></td></tr><tr><td>Invoice 102</td><td><button>Open</button></td></tr></table><article><h3>Blue mug</h3><p>Nice</p><button>Add</button></article><article><h3>Red mug</h3><button>Add</button></article><button>Only one</button>';

  it('say which row or card they belong to, in the reading and in the prompt', async () => {
    document.body.innerHTML = table;
    const page = await read();
    expect(page.elements.map((e) => [e.name, e.near])).toEqual([
      ['Open', 'Invoice 101'],
      ['Open', 'Invoice 102'],
      ['Add', 'Blue mug'],
      ['Add', 'Red mug'],
      ['Only one', undefined],
    ]);
    expect(renderContext({ goal: 'Open invoice 102', constraints: [], planOutline: '', currentStep: 's', stepKind: 'act', variables: {}, history: [], notes: [], page } as never)).toContain('in="Invoice 102"');
  });

  it('and so does the refusal of an ambiguous target', async () => {
    document.body.innerHTML = table;
    const r = await run({ type: 'click', target: { role: 'button', name: 'Open' } });
    expect(r.error?.code).toBe('AMBIGUOUS_TARGET');
    expect(r.error?.details?.candidates?.map((c) => c.near)).toEqual(['Invoice 101', 'Invoice 102']);
  });

  it('nothing is said when nothing sets them apart', async () => {
    document.body.innerHTML = '<div><button>Go</button><button>Go</button></div>';
    expect((await read()).elements.map((e) => e.near)).toEqual([undefined, undefined]);
  });
});
