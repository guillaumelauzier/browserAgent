/**
 * #238: the content side of a query snapshot (`includeHidden`): hidden elements included and marked, document order,
 * native <select> options (capped at 200), and a sensitive field's value length only. Synthetic DOM (jsdom).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOMInspector, QUERY_VALUE_MAX, RefRegistry, SELECT_OPTIONS_MAX } from '../../src/browser/dom/DOMInspector';
import { evaluateDomQuery, parseDomQuery } from '../../src/agent/domQuery';

beforeEach(() => {
  // jsdom has no layout: elements are given a box unless they are display:none.
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const hidden = getComputedStyle(this).display === 'none' || !!this.closest('[hidden]');
    return { x: 0, y: 0, left: 0, top: 0, right: hidden ? 0 : 80, bottom: hidden ? 0 : 20, width: hidden ? 0 : 80, height: hidden ? 0 : 20, toJSON: () => ({}) } as DOMRect;
  });
});
afterEach(() => {
  document.body.innerHTML = '';
});

const inspect = (html: string, includeHidden = true) => {
  document.body.innerHTML = html;
  return new DOMInspector(new RefRegistry(), document).snapshot({ includeHidden, maxElements: 2000 });
};

describe('#238 query snapshot', () => {
  it('includes hidden elements, marked, in document order; the default snapshot still omits them', () => {
    const html = '<button>Delete</button><button style="display:none">Delete</button><button>Delete</button><button>Save</button>';
    const q = inspect(html);
    expect(q.elements.map((e) => [e.name, e.visible])).toEqual([
      ['Delete', true],
      ['Delete', false],
      ['Delete', true],
      ['Save', true],
    ]);
    expect(evaluateDomQuery(parseDomQuery('How many visible Delete buttons are there?')!, { snapshot: q })).toMatchObject({ total: 2, hidden: 1 });
    expect(inspect(html, false).elements.map((e) => e.name)).toEqual(['Delete', 'Delete', 'Save']);
  });

  it('records both enabled and disabled states in ordinary and detailed snapshots', () => {
    const html = '<button>Available</button><button disabled>Taken</button><div role="button" aria-disabled="true">Unavailable</div><fieldset disabled><legend>Group</legend><input aria-label="Inherited"><input aria-label="Radio" type="radio"></fieldset>';
    for (const includeHidden of [false, true]) {
      const q = inspect(html, includeHidden);
      for (const [name, disabled] of [['Available', false], ['Taken', true], ['Unavailable', true], ['Inherited', true], ['Radio', true]] as const) {
        expect(q.elements.find((e) => e.name === name), name).toMatchObject({ disabled });
      }
    }
  });

  it('lists a native select’s options with value, selected, disabled and optgroup label', () => {
    const q = inspect(`<label for="c">Country</label><select id="c"><option value="" disabled>Choose…</option><optgroup label="Americas"><option value="ca">Canada</option></optgroup><optgroup label="Europe" disabled><option value="fr" selected>France</option></optgroup></select>`);
    const sel = q.elements.find((e) => e.tag === 'select')!;
    expect(sel).toMatchObject({ name: 'Country', value: 'fr', selectedText: 'France', optionCount: 3 });
    expect(sel.options).toEqual([
      { text: 'Choose…', value: '', selected: false, disabled: true },
      { text: 'Canada', value: 'ca', selected: false, disabled: false, group: 'Americas' },
      { text: 'France', value: 'fr', selected: true, disabled: true, group: 'Europe' },
    ]);
  });

  it(`caps the options at ${SELECT_OPTIONS_MAX} and counts the rest`, () => {
    const opts = Array.from({ length: 260 }, (_, i) => `<option>${i}</option>`).join('');
    const sel = inspect(`<select aria-label="Many">${opts}</select>`).elements[0]!;
    expect(sel.options).toHaveLength(SELECT_OPTIONS_MAX);
    expect(sel.optionCount).toBe(260);
  });

  it('reads the rendered options of a linked ARIA listbox without opening a closed combobox', () => {
    const html = `<input role="combobox" aria-label="Country" aria-controls="choices" aria-expanded="true">
      <div role="listbox" id="choices"><div role="group" aria-label="Europe">
        <div role="option" aria-selected="true">France</div>
        <div role="option" aria-disabled="true">Spain</div>
        <div role="option" hidden>Hidden sentinel</div>
      </div></div><div role="listbox"><div role="option">Other list</div></div>`;
    const combo = (markup: string) => inspect(markup).elements.find((e) => e.role === 'combobox');
    expect(combo(html)).toMatchObject({ optionCount: 2, selectedText: 'France', options: [
      { text: 'France', selected: true, disabled: false, group: 'Europe' },
      { text: 'Spain', selected: false, disabled: true, group: 'Europe' },
    ] });
    expect(combo(html.replace('aria-expanded="true"', 'aria-expanded="false"'))).not.toHaveProperty('options');
    expect(combo(html.replace('aria-controls="choices"', 'aria-controls="missing"'))).not.toHaveProperty('options');
  });

  it('a password field gives its length only; options and lengths are not added to ordinary snapshots', () => {
    const html = '<label>Password <input type="password" value="canary-pw-4410"></label><select aria-label="S"><option>A</option></select>';
    const q = inspect(html);
    const pw = q.elements.find((e) => e.type === 'password')!;
    expect(pw).toMatchObject({ sensitiveField: 'password', valueLength: 14 });
    expect(JSON.stringify(q)).not.toContain('canary-pw-4410');
    const plain = inspect(html, false);
    expect(plain.elements.find((e) => e.type === 'password')).not.toHaveProperty('valueLength');
    expect(plain.elements.find((e) => e.tag === 'select')).not.toHaveProperty('options');
  });

  const answer = (instruction: string, html: string) => {
    const q = parseDomQuery(instruction);
    expect(q, instruction).toBeDefined();
    return evaluateDomQuery(q!, { snapshot: inspect(html) });
  };
  const notes = (value: string) => `<label>Notes <textarea>${value}</textarea></label>`;

  it('compares a field value past the 120 characters an ordinary snapshot keeps', () => {
    const html = notes(`${'a'.repeat(400)} urgent`);
    expect(answer('Verify that the Notes field contains "urgent"', html).outcome).toBe('passed');
    expect(answer('Verify that the Notes field contains "routine"', html).outcome).toBe('failed');
    expect(answer(`Verify that the Notes field is "${'a'.repeat(120)}"`, html).outcome).toBe('failed');
    expect(answer(`Verify that the Notes field is "${'a'.repeat(160)}"`, notes('a'.repeat(160))).outcome).toBe('passed');
    expect(inspect(html, false).elements[0]!.value).toHaveLength(120);
    expect(inspect(html, false).elements[0]).not.toHaveProperty('valueTruncated');
  });

  it('a value longer than the read bound is marked, and what the unread rest could change is not certain', () => {
    const html = notes(`start ${'a'.repeat(QUERY_VALUE_MAX)} urgent`);
    expect(inspect(html).elements[0]).toMatchObject({ valueTruncated: true, valueLength: QUERY_VALUE_MAX + 13 });
    expect(answer('Verify that the Notes field contains "start"', html).outcome).toBe('passed');
    expect(answer('Verify that the Notes field contains "urgent"', html)).toMatchObject({ outcome: 'inconclusive', answer: expect.stringContaining('only the first 5,000 characters') });
    expect(answer('Verify that the Notes field is "start"', html).outcome).toBe('failed');
    expect(answer('Is the Notes field empty?', notes(`${' '.repeat(QUERY_VALUE_MAX)}x`)).outcome).toBe('inconclusive');
  });

  it('marks a cut rich-text value even when collapsing its spaces shortens it', () => {
    const html = `<div contenteditable="true" role="textbox" aria-label="Notes">${`<p>${'a'.repeat(50)}</p>${' '.repeat(50)}`.repeat(120)}<p>urgent</p></div>`;
    expect(inspect(html).elements[0]).toMatchObject({ valueTruncated: true });
    expect(answer('Verify that the Notes field contains "urgent"', html).outcome).toBe('inconclusive');
  });

  it('each selected option of a multiple select counts as selected', () => {
    const html = '<label>Tags <select multiple><option value="fr" selected>France</option><option value="es" selected>Spain</option><option value="pe">Peru</option></select></label>';
    expect(answer('Verify that "France" is selected in the Tags dropdown', html).outcome).toBe('passed');
    expect(answer('Is "Spain" selected in the Tags dropdown?', html).answer).toBe('Yes: The selected options are "France, Spain".');
    expect(answer('Verify that "Peru" is selected in the Tags dropdown', html).outcome).toBe('failed');
  });

  it('an option selected past the listed ones is not certain in a multiple select, and still known in a single one', () => {
    const list = (attr: string) => `<label>Item <select ${attr}>${Array.from({ length: 260 }, (_, i) => `<option${i === 230 || (attr && i === 1) ? ' selected' : ''}>Item ${i}</option>`).join('')}</select></label>`;
    expect(answer('Verify that "Item 1" is selected in the Item dropdown', list('multiple')).outcome).toBe('passed');
    expect(answer('Verify that "Item 230" is selected in the Item dropdown', list('multiple')).outcome).toBe('inconclusive');
    expect(answer('Verify that "Item 230" is selected in the Item dropdown', list('')).outcome).toBe('passed');
    expect(answer('Verify that "Item 240" is selected in the Item dropdown', list('')).outcome).toBe('failed');
  });

  it('compares option texts longer than 120 characters whole', () => {
    const long = 'b'.repeat(150);
    const html = `<label>Item <select><option selected>${long}</option></select></label>`;
    expect(answer(`Verify that "${long}" is selected in the Item dropdown`, html).outcome).toBe('passed');
    expect(answer(`Verify that "${'b'.repeat(120)}" is selected in the Item dropdown`, html).outcome).toBe('failed');
  });
});
