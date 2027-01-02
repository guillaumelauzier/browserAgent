import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DOMInspector, RefRegistry } from '../../src/browser/dom/DOMInspector';
import { ElementLocator, matchQuality } from '../../src/browser/dom/ElementLocator';
import { AgentError } from '../../src/shared/types/results';

let inspector: DOMInspector;
let locator: ElementLocator;

function setup(html: string) {
  document.body.innerHTML = html;
  inspector = new DOMInspector(new RefRegistry(), document);
  locator = new ElementLocator(inspector, document);
}

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return (e as AgentError).code;
  }
  return 'NO_ERROR';
}

describe('matchQuality', () => {
  it('ranks exact > case-insensitive > prefix > substring', () => {
    expect(matchQuality('Contact', 'Contact', false)).toBe(3);
    expect(matchQuality('contact', 'Contact', false)).toBe(2);
    expect(matchQuality('Contact us', 'contact', false)).toBe(1.5);
    expect(matchQuality('Get in contact', 'contact', false)).toBe(1);
    expect(matchQuality('Get in contact', 'contact', true)).toBe(0);
  });
});

describe('ElementLocator', () => {
  beforeEach(() =>
    setup(`
      <nav><a href="/a">Home</a><a href="/contact">Contact</a></nav>
      <button>Contact info</button>
      <button>Save</button><button>Save</button>
      <label>Email <input name="email"></label>
      <input placeholder="Search products">
      <button style="display:none">Hidden</button>
      <a href="/x"><span>Pricing</span></a>
      <div class="card" onclick="void 0"><button>Open</button></div>
    `),
  );

  it('finds by role + name', () => {
    const r = locator.locate({ role: 'button', name: 'Contact info' });
    expect(r.description.tag).toBe('button');
  });

  it('prefers the best match over substring matches', () => {
    // "Contact" link is exact; "Contact info" button is only a prefix match.
    const r = locator.locate({ name: 'Contact' });
    expect(r.description.role).toBe('link');
  });

  it('refuses ambiguous targets with candidate list', () => {
    try {
      locator.locate({ role: 'button', name: 'Save' });
      expect.unreachable();
    } catch (e) {
      const err = e as AgentError;
      expect(err.code).toBe('AMBIGUOUS_TARGET');
      expect((err.details?.candidates as unknown[]).length).toBe(2);
    }
  });

  it('nth disambiguates in document order', () => {
    const second = locator.locate({ role: 'button', name: 'Save', nth: 1 });
    const buttons = Array.from(document.querySelectorAll('button')).filter((b) => b.textContent === 'Save');
    expect(second.element).toBe(buttons[1]);
    expect(code(() => locator.locate({ role: 'button', name: 'Save', nth: 5 }))).toBe('TARGET_NOT_FOUND');
  });

  it('finds inputs by label and placeholder', () => {
    expect((locator.locate({ label: 'Email' }).element as HTMLInputElement).name).toBe('email');
    expect(locator.locate({ placeholder: 'search' }).element.tagName).toBe('INPUT');
  });

  it('textbox role matches searchbox-like inputs', () => {
    expect(locator.locate({ role: 'textbox', name: 'Email' }).element.tagName).toBe('INPUT');
  });

  it('text targets resolve to the enclosing control, not the inner span', () => {
    expect(locator.locate({ text: 'Pricing' }).element.tagName).toBe('A');
  });

  it('prefers the inner control over a clickable container', () => {
    expect(locator.locate({ text: 'Open' }).element.tagName).toBe('BUTTON');
  });

  it('reports not found and invalid selectors', () => {
    expect(code(() => locator.locate({ name: 'Nope' }))).toBe('TARGET_NOT_FOUND');
    expect(code(() => locator.locate({ selector: '[[' }))).toBe('INVALID_ACTION');
    expect(code(() => locator.locate({}))).toBe('INVALID_ACTION');
  });

  it('refs are stable and detect detached elements', () => {
    const snap = inspector.snapshot();
    const save = snap.elements.find((e) => e.name === 'Contact info')!;
    expect(locator.locate({ ref: save.ref }).element.textContent).toBe('Contact info');
    expect(inspector.snapshot().elements.find((e) => e.name === 'Contact info')!.ref).toBe(save.ref);
    locator.locate({ ref: save.ref }).element.remove();
    expect(code(() => locator.locate({ ref: save.ref }))).toBe('STALE_REF');
    expect(code(() => locator.locate({ ref: 'e9999' }))).toBe('STALE_REF');
  });

  it('snapshot excludes hidden elements', () => {
    const names = inspector.snapshot().elements.map((e) => e.name);
    expect(names).toContain('Contact info');
    expect(names).not.toContain('Hidden');
  });
});

describe('DOMInspector sensitive fields', () => {
  it('caps detailed snapshot work without dropping redaction geometry or weakening stale-ref checks', () => {
    setup('<button>Save</button><button>Save</button><input type="password" value="synthetic">');
    const describe = vi.spyOn(inspector, 'describe');
    const snapshot = inspector.snapshot({ maxElements: 1 });
    expect(describe).toHaveBeenCalledTimes(1);
    expect(snapshot).toMatchObject({ elements: [{ name: 'Save' }], truncated: 2, sensitive: [{ kind: 'password' }] });
    expect(JSON.stringify(snapshot)).not.toContain('synthetic');
    const shown = snapshot.elements[0]!;
    document.querySelector('button')!.remove();
    // The omitted button was already on this page. It must not be used as the missing button.
    expect(() => locator.locate({ ref: shown.ref })).toThrow(/was removed from the page/);
  });

  it('never exposes password values', () => {
    setup('<input type="password" value="hunter2"><input autocomplete="cc-number" value="4111">');
    const els = inspector.snapshot().elements;
    expect(els.map((e) => e.sensitiveField)).toEqual(['password', 'payment']);
    expect(els.every((e) => e.value === undefined)).toBe(true);
  });

  it('traverses open shadow roots', () => {
    setup('<div id="host"></div>');
    const root = document.getElementById('host')!.attachShadow({ mode: 'open' });
    root.innerHTML = '<button>Shadow action</button>';
    expect(locator.locate({ role: 'button', name: 'Shadow action' }).element.textContent).toBe('Shadow action');
  });
});

describe('expandable state (Live Test 08)', () => {
  it('reports aria-expanded and the open state of a native <details> on its <summary>', () => {
    setup('<button aria-expanded="false" aria-controls="p">Shipping details</button><div id="p" hidden>x</div><details><summary>FAQ</summary>a</details><details open><summary>Returns</summary>b</details>');
    const els = inspector.snapshot().elements;
    expect(els.find((e) => e.name === 'Shipping details')?.expanded).toBe(false);
    expect(els.find((e) => e.tag === 'summary' && e.name === 'FAQ')?.expanded).toBe(false);
    expect(els.find((e) => e.tag === 'summary' && e.name === 'Returns')?.expanded).toBe(true);
  });
});
