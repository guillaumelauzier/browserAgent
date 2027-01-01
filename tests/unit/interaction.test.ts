import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClickController } from '../../src/browser/interaction/ClickController';
import { FormController } from '../../src/browser/interaction/FormController';
import { TypingController } from '../../src/browser/interaction/TypingController';
import { AgentError } from '../../src/shared/types/results';

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('ClickController', () => {
  it('dispatches pointer, mouse and click events in order', () => {
    document.body.innerHTML = '<button id="b">Go</button>';
    const b = document.getElementById('b')!;
    const seen: string[] = [];
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) b.addEventListener(t, () => seen.push(t));
    new ClickController().click(b);
    expect(seen).toEqual(['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
  });

  it('refuses disabled elements', () => {
    document.body.innerHTML = '<button id="b" disabled>Go</button>';
    expect(() => new ClickController().click(document.getElementById('b')!)).toThrowError(AgentError);
  });

  it('detects occlusion via hit-testing', () => {
    document.body.innerHTML = '<button id="b">Go</button><div id="overlay">Cookie banner</div>';
    const overlay = document.getElementById('overlay')!;
    (document as unknown as { elementFromPoint: () => Element }).elementFromPoint = () => overlay;
    try {
      new ClickController().click(document.getElementById('b')!);
      expect.unreachable();
    } catch (e) {
      expect((e as AgentError).code).toBe('TARGET_OCCLUDED');
    } finally {
      delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
    }
  });

  it('accepts hits on descendants and on the element label', () => {
    document.body.innerHTML = '<button id="b"><span id="s">Go</span></button><label id="l" for="c">Agree</label><input id="c" type="checkbox">';
    const doc = document as unknown as { elementFromPoint: () => Element };
    doc.elementFromPoint = () => document.getElementById('s')!;
    expect(() => new ClickController().click(document.getElementById('b')!)).not.toThrow();
    doc.elementFromPoint = () => document.getElementById('l')!;
    expect(() => new ClickController().click(document.getElementById('c')!)).not.toThrow();
    delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
  });
});

describe('TypingController', () => {
  it('replaces value and fires input/change events', () => {
    document.body.innerHTML = '<input id="i" value="old">';
    const i = document.getElementById('i') as HTMLInputElement;
    const events: string[] = [];
    i.addEventListener('input', () => events.push('input'));
    i.addEventListener('change', () => events.push('change'));
    const out = new TypingController().type(i, 'hello', { clear: true });
    expect(i.value).toBe('hello');
    expect(out.value).toBe('hello');
    expect(out.mode).toBe('replace');
    expect(events).toContain('input');
    expect(events.at(-1)).toBe('change');
  });

  it('appends when clear is false', () => {
    document.body.innerHTML = '<textarea id="t">abc</textarea>';
    const out = new TypingController().type(document.getElementById('t')!, 'def', { clear: false });
    expect(out.value).toBe('abcdef');
    expect(out.mode).toBe('append');
  });

  it('works with framework value trackers (React-style instance setter)', () => {
    document.body.innerHTML = '<input id="i">';
    const i = document.getElementById('i') as HTMLInputElement;
    // Simulate React overriding the instance property: writes via `el.value =` are swallowed.
    let tracked = '';
    Object.defineProperty(i, 'value', {
      configurable: true,
      get: () => Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.get!.call(i),
      set: (v: string) => {
        tracked = v;
      },
    });
    const onInput = vi.fn();
    i.addEventListener('input', onInput);
    new TypingController().type(i, 'abc', { clear: true, perCharacter: false });
    expect(i.value).toBe('abc');
    expect(tracked).toBe('');
    expect(onInput).toHaveBeenCalled();
  });

  it('resolves a label to its control and types into contenteditable', () => {
    document.body.innerHTML = '<label for="n">Name</label><input id="n"><div id="ce" contenteditable="true">x</div>';
    const t = new TypingController();
    expect(t.type(document.querySelector('label')!, 'Ada', { clear: true }).value).toBe('Ada');
    expect(t.type(document.getElementById('ce')!, 'hello', { clear: true }).value).toBe('hello');
  });

  describe('fields that take only a whole value (#447)', () => {
    const field = (type: string, value = '') => {
      document.body.innerHTML = `<input id="i" type="${type}" value="${value}">`;
      const i = document.getElementById('i') as HTMLInputElement;
      const events: string[] = [];
      for (const t of ['input', 'change']) i.addEventListener(t, () => events.push(`${t} ${i.value}`));
      return { i, events };
    };
    const type = (i: Element, text: string, clear = true) => new TypingController().type(i, text, { clear });

    it.each([
      ['date', '2025-01-02', '2026-04-01'], ['time', '01:00', '09:30'], ['month', '2025-01', '2026-04'], ['week', '2025-W01', '2026-W14'],
      ['datetime-local', '2025-01-02T01:00', '2026-04-01T09:30'], ['number', '7', '-5'], ['number', '7', '1.5'], ['number', '7', '1e3'],
    ])('%s: replaces %s with %s in one change', (kind, old, value) => {
      for (const from of ['', old]) {
        const { i, events } = field(kind, from);
        expect(type(i, value)).toMatchObject({ value, expected: value, mode: 'replace' });
        expect(i.value).toBe(value);
        expect(events).toEqual([`input ${value}`, `change ${value}`]);
      }
    });

    it('refuses a value the field does not accept, and leaves the field alone', () => {
      for (const [kind, old, text] of [['date', '2025-01-02', '01/04/2026'], ['number', '7', 'abc'], ['time', '01:00', '9.30']] as const) {
        const { i, events } = field(kind, old);
        expect(() => type(i, text)).toThrowError(/not a complete value/);
        expect(i.value).toBe(old);
        expect(events).toEqual([]);
      }
    });

    it('leaves no part of a number behind when the page blocks a key', () => {
      const { i } = field('number', '7');
      const keys: string[] = [];
      i.addEventListener('keydown', (e) => {
        keys.push(e.key);
        if (e.key === '-') e.preventDefault();
      });
      const out = type(i, '-5');
      expect(keys).toEqual(['-', '5']);
      expect(i.value).toBe('7');
      expect(out.value).not.toBe(out.expected);
    });

    it('says how the browser writes the value, adds to a number, and empties a field', () => {
      expect(type(field('datetime-local').i, '2026-04-01 09:30').expected).toBe('2026-04-01T09:30');
      expect(type(field('number').i, ' +42 ')).toMatchObject({ value: '42', expected: '42' });
      expect(type(field('number', '1').i, '.5', false).value).toBe('1.5');
      expect(type(field('date', '2025-01-02').i, '').value).toBe('');
    });
  });

  it('rejects non-editable targets', () => {
    document.body.innerHTML = '<p id="p">text</p>';
    expect(() => new TypingController().type(document.getElementById('p')!, 'x', { clear: true })).toThrowError(/not an editable/);
  });
});

describe('FormController', () => {
  const forms = () => new FormController(new ClickController());

  it('selects by value or label and fires change', () => {
    document.body.innerHTML = '<select id="s"><option value="ca">Canada</option><option value="fr">France</option></select>';
    const s = document.getElementById('s') as HTMLSelectElement;
    const onChange = vi.fn();
    s.addEventListener('change', onChange);
    expect(forms().select(s, 'France')).toEqual({ value: 'fr', label: 'France', changed: true, verified: true });
    expect(forms().select(s, 'ca').label).toBe('Canada');
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(() => forms().select(s, 'Spain')).toThrowError(/No option/);
  });

  it('checks and unchecks checkboxes idempotently', () => {
    document.body.innerHTML = '<input id="c" type="checkbox">';
    const c = document.getElementById('c') as HTMLInputElement;
    expect(forms().setChecked(c, true)).toEqual({ checked: true, clicked: true });
    expect(forms().setChecked(c, true)).toEqual({ checked: true, clicked: false });
    expect(forms().setChecked(c, false).checked).toBe(false);
  });

  it('does not re-select an option that is already selected (no input or change event; Live Test 08)', () => {
    document.body.innerHTML = '<select id="s"><option value="1">Option 1</option><option value="2">Option 2</option></select>';
    const s = document.getElementById('s') as HTMLSelectElement;
    const events = vi.fn();
    s.addEventListener('change', events);
    s.addEventListener('input', events);
    expect(forms().select(s, 'Option 2')).toEqual({ value: '2', label: 'Option 2', changed: true, verified: true });
    expect(forms().select(s, 'Option 2')).toEqual({ value: '2', label: 'Option 2', changed: false, verified: true });
    expect(forms().select(s, '2').changed).toBe(false);
    expect(events).toHaveBeenCalledTimes(2);
  });

  it('reports the live selection when a change handler restores the previous value', () => {
    document.body.innerHTML = '<select id="s"><option value="basic">Basic</option><option value="pro" label="Premium">Internal text</option></select>';
    const s = document.getElementById('s') as HTMLSelectElement;
    s.addEventListener('change', () => { s.value = 'basic'; });
    expect(forms().select(s, 'Premium')).toEqual({ value: 'basic', label: 'Basic', changed: true, verified: false });
  });

  it('switches (aria-checked) are set idempotently too', () => {
    document.body.innerHTML = '<button id="sw" role="switch" aria-checked="true">Dark mode</button>';
    const sw = document.getElementById('sw')!;
    const click = vi.fn(() => sw.setAttribute('aria-checked', sw.getAttribute('aria-checked') === 'true' ? 'false' : 'true'));
    sw.addEventListener('click', click);
    expect(forms().setChecked(sw, true)).toEqual({ checked: true, clicked: false });
    expect(forms().setChecked(sw, false)).toEqual({ checked: false, clicked: true });
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('refuses to uncheck a radio directly', () => {
    document.body.innerHTML = '<input id="r" type="radio" checked>';
    expect(() => forms().setChecked(document.getElementById('r')!, false)).toThrowError(/radio/);
  });
});
