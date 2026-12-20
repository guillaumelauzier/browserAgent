/**
 * Natural-language regression corpus for routine intents (#174, #238, #239). Equivalent wordings compile to the same
 * primitives; wordings that are ambiguous, contradictory or unbounded do not compile (the model path, unchanged).
 * Pure parsing only: execution is covered by tests/integration/routine-actions.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { clauses, compileInstruction, describePrimitive, MAX_REPEAT, ordinalOf, parseToggle, type Primitive } from '../../src/agent/deterministic/primitives';
import { parseDomQuery } from '../../src/agent/domQuery';

const steps = (s: string): Primitive[] | undefined => compileInstruction(s)?.steps;
const NAME = { name: 'Name' };

describe('equivalent wordings compile to the same primitives', () => {
  const replaceName = [{ kind: 'type', field: NAME, value: 'Bob' }, { kind: 'verify', check: { kind: 'value', field: NAME, value: 'Bob' } }];
  for (const s of ['Replace the text in the Name field with "Bob"', 'Replace the Name field’s value with Bob', 'Replace the contents of the Name field with Bob', 'Change the Name field to Bob', 'Set the Name field to "Bob"', 'Update the Name field to Bob', 'Please set the value of the Name field to Bob']) {
    it(`whole replacement: ${s}`, () => expect(steps(s)).toEqual(replaceName));
  }
  for (const s of ['Clear the Notes field', 'Empty the Notes field', 'Erase the text in the Notes field', 'Delete the text in the Notes field', 'Remove the contents of the Notes field', 'Clear out the Notes text area']) {
    it(`clear: ${s}`, () => expect(steps(s)).toEqual([{ kind: 'edit', field: { name: 'Notes' }, op: 'clear', text: '' }]));
  }
  for (const s of ['Append " Jr" to the Name field', 'Add " Jr" to the end of the Name field', 'Add " Jr" at the end of the Name field']) {
    it(`append: ${s}`, () => expect(steps(s)).toEqual([{ kind: 'edit', field: NAME, op: 'append', text: ' Jr' }]));
  }
  for (const s of ['Replace "Alice" with "Bob" in the Name field', 'In the Name field, replace "Alice" with "Bob"', 'Replace “Alice” with “Bob” in the Name field']) {
    it(`partial replacement: ${s}`, () => expect(steps(s)).toEqual([{ kind: 'edit', field: NAME, op: 'replace', find: 'Alice', text: 'Bob' }]));
  }
  for (const s of ['Set the Country dropdown to France', 'Change the Country dropdown to "France"', 'Select France from the Country dropdown and verify the selection', 'Make sure the Country dropdown is set to France']) {
    it(`dropdown: ${s}`, () => expect(steps(s)?.[0]).toEqual({ kind: 'select', field: { name: 'Country' }, option: 'France' }));
  }
  for (const [s, ordinal] of [
    ['Click the first Delete button', 1],
    ['Click the 2nd Delete button', 2],
    ['Press the third Delete button', 3],
    ['Click the last Delete button', -1],
    ['Click the 11th Delete button', 11],
    ['Click Delete button number 2', 2],
    ['Click the Delete button #2', 2],
    ['Tap the Delete button number 4', 4],
  ] as const) {
    it(`position: ${s}`, () => expect(steps(s)).toEqual([{ kind: 'click', target: { name: 'Delete', role: 'button', ordinal }, times: 1 }]));
  }
  for (const [s, ordinal] of [
    ['Check the 2nd checkbox', 2],
    ['Check checkbox 2', 2],
    ['Tick the checkbox number 3', 3],
    ['Check the last checkbox', -1],
    ['Uncheck the sixth checkbox', 6],
  ] as const) {
    it(`toggle position: ${s}`, () => expect(steps(s)?.[0]).toMatchObject({ kind: 'check', target: { name: '', role: 'checkbox', ordinal } }));
  }
  for (const s of ['Click Save', 'Click "Save"', 'Press Save', 'Click on Save']) {
    it(`a control named without its kind: ${s}`, () => expect(steps(s)).toEqual([{ kind: 'click', target: { name: 'Save', role: 'control' }, times: 1 }]));
  }
});

describe('exact-value and contains assertions in a routine', () => {
  const value = (s: string) => steps(`Type Bob into the Name field and ${s}`)?.[1];
  it('"is" a quoted value: the whole value', () => expect(value('verify that the Name field is "Bob"')).toEqual({ kind: 'verify', check: { kind: 'value', field: NAME, value: 'Bob' } }));
  it('"contains exactly": the whole value', () => expect(value('verify that the Name field contains exactly "Bob"')).toEqual({ kind: 'verify', check: { kind: 'value', field: NAME, value: 'Bob' } }));
  it('"contains": a part of the value', () => expect(value('verify that the Name field contains "Bo"')).toEqual({ kind: 'verify', check: { kind: 'value', field: NAME, value: 'Bo', match: 'contains' } }));
  it('"is empty": an empty value', () => expect(value('verify that the Name field is empty')).toEqual({ kind: 'verify', check: { kind: 'value', field: NAME, value: '' } }));
  it('a checkbox state stays a state, never a value', () => expect(value('verify that the Terms check box is checked')).toMatchObject({ check: { kind: 'checked' } }));
  it('descriptions say what is checked', () => {
    expect(describePrimitive({ kind: 'verify', check: { kind: 'value', field: NAME, value: '' } })).toBe('Verify the value of the "Name" field is empty');
    expect(describePrimitive({ kind: 'verify', check: { kind: 'value', field: NAME, value: 'Bo', match: 'contains' } })).toBe('Verify the value of the "Name" field contains "Bo"');
    expect(describePrimitive({ kind: 'click', target: { name: 'Delete', role: 'button', ordinal: 12 }, times: 2 })).toBe('Click the 12th "Delete" button 2 times');
  });
});

describe('composition into one plan', () => {
  it('commas and "and" outside quotes split clauses; quoted text never does', () => {
    expect(clauses('Type "Salt, and pepper" into the Notes field, check the Terms checkbox and click Save')).toEqual(['Type "Salt, and pepper" into the Notes field', 'check the Terms checkbox', 'click Save']);
    expect(clauses('Click the Save button')).toBeUndefined();
  });
  it('a three-clause sentence compiles into three primitives', () => {
    expect(steps('Type Alice into the Name field, check the Terms checkbox and select "France" from the Country dropdown')?.map((p) => p.kind)).toEqual(['type', 'check', 'select']);
  });
  it('the whole sentence is tried first: a name with "and" stays one control', () => {
    expect(steps('Check the Terms and Conditions checkbox')).toEqual([{ kind: 'check', target: { name: 'Terms and Conditions', role: 'checkbox' }, checked: true }]);
    expect(steps('Type Tom and Jerry into the Name field')).toEqual([{ kind: 'type', field: NAME, value: 'Tom and Jerry' }]);
  });
  it('a protection stated as a clause is a constraint of the instruction', () => {
    expect(compileInstruction('Type Alice into the Name field and leave the Newsletter checkbox unchanged')?.constraints.protect).toEqual([{ kind: 'toggle', target: { name: 'Newsletter', role: 'checkbox' } }]);
  });
  it('changing what a clause protects is contradictory: not compiled', () => {
    expect(steps('Check the Terms checkbox and leave the Terms checkbox unchanged')).toBeUndefined();
  });
});

describe('not compiled: ambiguous, unbounded or not routine (the model path, unchanged)', () => {
  for (const s of [
    'Click the Delete button 500 times',
    `Click the Delete button ${MAX_REPEAT + 1} times`,
    'Click the first Delete button 21 times',
    'Click Save and close the dialog',
    'Click it',
    'Click the first one',
    'Delete the first item',
    'Remove two items',
    'Delete the Name field',
    'Type Bob into the Name field and make the form look nicer',
    'Replace Alice with Bob in the Name field',
    'Set the Terms checkbox to maybe',
    'Press Enter',
    'Press the Escape key',
    'Press Ctrl+S',
    'Click the 0th Delete button',
    'Click the 2th Delete button',
  ]) {
    it(s, () => expect(compileInstruction(s)).toBeUndefined());
  }
  it('ordinals: only correctly written ones', () => {
    expect([ordinalOf('1st'), ordinalOf('2nd'), ordinalOf('3rd'), ordinalOf('11th'), ordinalOf('22nd'), ordinalOf('2th'), ordinalOf('tenth'), ordinalOf('last')]).toEqual([1, 2, 3, 11, 22, undefined, 10, -1]);
    expect(parseToggle('checkbox 0')).toBeUndefined();
  });
});

describe('read-only wordings (domQuery): equivalent questions about one page', () => {
  for (const s of ['What are the dropdown options?', 'List the dropdown options', 'What options does the dropdown have?', 'Show me the dropdown options']) {
    it(`unnamed dropdown options: ${s}`, () => expect(parseDomQuery(s)).toMatchObject({ kind: 'options', mode: 'list', target: { role: 'dropdown' } }));
  }
  for (const s of ['List the Country dropdown options', 'What options are available in the Country dropdown?', 'Which options can I choose in the Country dropdown?', "What are the Country dropdown's options?"]) {
    it(`named dropdown options: ${s}`, () => expect(parseDomQuery(s)).toMatchObject({ kind: 'options', mode: 'list', target: { role: 'dropdown', name: 'Country' } }));
  }
  it('empty and exact value', () => {
    expect(parseDomQuery('Is the Notes field empty?')).toMatchObject({ kind: 'value', expected: '', match: 'equals', assert: false });
    expect(parseDomQuery('Verify that the Notes field is blank')).toMatchObject({ kind: 'value', expected: '', assert: true });
    expect(parseDomQuery('Verify that the Name field is "Bob"')).toMatchObject({ kind: 'value', expected: 'Bob', match: 'equals', assert: true });
    expect(parseDomQuery('Verify that the Name field contains exactly "Bob"')).toMatchObject({ kind: 'value', match: 'equals' });
    expect(parseDomQuery('Verify that the Name field contains "Bo"')).toMatchObject({ kind: 'value', match: 'contains' });
    expect(parseDomQuery('What is in the Name field?')).toMatchObject({ kind: 'value', match: 'equals', assert: false });
    expect(parseDomQuery('What is in the Name field?')).not.toHaveProperty('expected');
    expect(parseDomQuery('Verify that the Country dropdown is "France"')).toMatchObject({ kind: 'selected', expected: 'France' });
  });
  it('numbered targets', () => {
    expect(parseDomQuery('Is checkbox 2 checked?')).toMatchObject({ kind: 'state', target: { role: 'checkbox', ordinal: 2 } });
    expect(parseDomQuery('Is the Delete button #2 enabled?')).toMatchObject({ target: { role: 'button', name: 'Delete', ordinal: 2 } });
    expect(parseDomQuery('Is Delete button number 3 visible?')).toMatchObject({ target: { name: 'Delete', ordinal: 3 } });
  });
  it('an action stays an action: write-side wordings are never read-only queries', () => {
    for (const s of ['Clear the Notes field and verify that the Notes field is empty', 'Set the Name field to "Bob"', 'Click the 2nd Delete button', 'Type Bob into the Name field, check the Terms checkbox']) expect(parseDomQuery(s)).toBeUndefined();
  });
  it('prohibitions keep falling back', () => expect(parseDomQuery('Is the Notes field not empty?')).toBeUndefined());
});
