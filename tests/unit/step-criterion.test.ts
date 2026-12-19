/**
 * PERF-09 (#174): the machine-checkable completion criteria of act steps.
 * Synthetic step texts and results only.
 */
import { describe, expect, it } from 'vitest';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, ResolvedElement, VerificationStatus } from '../../src/shared/types/results';
import { criterionMet, stepCriterion } from '../../src/agent/verification/stepCriterion';
import { ResultVerifier } from '../../src/agent/verification/ResultVerifier';

const el = (p: Partial<ResolvedElement>): ResolvedElement => ({ ref: 'e1', role: 'button', name: '', tag: 'button', editable: false, visible: true, inViewport: true, box: { x: 0, y: 0, width: 10, height: 10 }, ...p });
const res = (action: BrowserAction, status: VerificationStatus = 'verified', target?: ResolvedElement, success = true, code?: 'STALE_REF' | 'TIMEOUT'): ActionResult => ({
  success,
  action,
  ...(target && { target }),
  verification: { status, evidence: status === 'verified' ? ['synthetic page changed'] : [] },
  ...(code && { error: { code, message: 'synthetic', retryable: false } }),
  timestamp: 0,
  durationMs: 1,
});
const box = el({ ref: 'e1', role: 'searchbox', tag: 'input', name: 'Query', editable: true });
const go = el({ ref: 'e2', role: 'button', name: 'Search' });
const typeQ = (text = 'synthetic widget', status: VerificationStatus = 'verified') => res({ type: 'type', target: { ref: 'e1' }, text }, status, box);
const clickGo = (status: VerificationStatus = 'verified', target = go) => res({ type: 'click', target: { ref: target.ref } }, status, target);
const link = el({ ref: 'e5', role: 'link', tag: 'a', name: 'Synthetic Widget A' });
const clickLink = (status: VerificationStatus = 'verified', target = link) => res({ type: 'click', target: { ref: target.ref } }, status, target);

describe('stepCriterion: only narrow single-activity forms have a criterion', () => {
  it.each([
    ['Search for "synthetic widget"', { kind: 'search', query: 'synthetic widget' }],
    ['Search this shop for "synthetic widget".', { kind: 'search', query: 'synthetic widget' }],
    ['search “synthetic widget”', { kind: 'search', query: 'synthetic widget' }],
    ['Open the result "Synthetic Widget A"', { kind: 'open', name: 'Synthetic Widget A' }],
    ['Click "Synthetic Widget A"', { kind: 'open', name: 'Synthetic Widget A' }],
    ['Follow the link "Synthetic docs and settings"', { kind: 'open', name: 'Synthetic docs and settings' }],
    ['Open "Synthetic Widget A" result', { kind: 'open', name: 'Synthetic Widget A' }],
  ])('%s', (text, expected) => expect(stepCriterion(text)).toEqual(expected));

  it.each([
    'Search for "synthetic widget" and open the first result',
    'Search for "synthetic widget", then open it',
    'Open the result "Synthetic Widget A" then read the price',
    'Search for synthetic widget',
    'Open Synthetic Widget A',
    'Read the price and remember it as price',
    'Remember that the widget is affordable as verdict',
    'Is the price under 20 EUR?',
    'Open "https://shop.example.test/item/a"',
    'Type "Synthetic Person" into Name',
    'Click "Synthetic A" or "Synthetic B"',
    'Fill in Name and Email, then click Submit',
    'Click "Delete" if it is shown',
  ])('none: %s', (text) => expect(stepCriterion(text)).toBeUndefined());
});

describe('criterionMet: only verified results count', () => {
  const search = { kind: 'search', query: 'synthetic widget' } as const;
  const open = { kind: 'open', name: 'Synthetic Widget A' } as const;

  it('search: the query typed (verified), then a verified submit as the last action', () => {
    expect(criterionMet(search, [typeQ(), clickGo()])).toMatch(/searched "synthetic widget" \(verified\)/);
    expect(criterionMet(search, [typeQ(), res({ type: 'pressKey', key: 'Enter' })])).toBeDefined();
    expect(criterionMet(search, [res({ type: 'type', target: { ref: 'e1' }, text: 'synthetic widget', pressEnter: true }, 'verified', box)])).toBeDefined();
    expect(criterionMet(search, [typeQ(), res({ type: 'inspectPage' }, 'not_applicable'), clickGo()])).toBeDefined();
  });

  it('search: not met without a submit, with another query, or with a button that does not submit', () => {
    expect(criterionMet(search, [typeQ()])).toBeUndefined();
    expect(criterionMet(search, [typeQ('other synthetic text'), clickGo()])).toBeUndefined();
    expect(criterionMet(search, [typeQ(), typeQ('changed synthetic text'), clickGo()])).toBeUndefined();
    expect(criterionMet(search, [clickGo()])).toBeUndefined();
    expect(criterionMet(search, [typeQ(), clickGo('verified', el({ ref: 'e9', role: 'button', name: 'Clear' }))])).toBeUndefined();
    expect(criterionMet(search, [typeQ(), res({ type: 'pressKey', key: 'Tab' })])).toBeUndefined();
    expect(criterionMet(search, [res({ type: 'type', target: { ref: 'e1' }, text: 'synthetic widget' }, 'verified', { ...box, editable: false }), clickGo()])).toBeUndefined();
  });

  it('open: a verified click on the named element as the last action', () => {
    expect(criterionMet(open, [clickLink()])).toMatch(/clicked link "Synthetic Widget A"/);
    expect(criterionMet(open, [clickLink('verified', el({ ref: 'e6', role: 'link', name: 'Synthetic Widget B' }))])).toBeUndefined();
    expect(criterionMet(open, [clickLink(), res({ type: 'extractText' }, 'not_applicable')])).toBeUndefined();
  });

  it('uncertain, unverified or failed results never complete a step', () => {
    for (const status of ['no_observable_change', 'failed', 'not_applicable'] as const) {
      expect(criterionMet(open, [clickLink(status)])).toBeUndefined();
      expect(criterionMet(search, [typeQ(), clickGo(status)])).toBeUndefined();
      // An earlier side effect that was not verified also blocks it.
      expect(criterionMet(search, [typeQ('synthetic widget', status), clickGo()])).toBeUndefined();
    }
    expect(criterionMet(open, [res({ type: 'click', target: { ref: 'e5' } }, 'not_applicable', link, false, 'TIMEOUT'), clickLink()])).toBeUndefined();
    expect(criterionMet(open, [])).toBeUndefined();
  });

  it('a stale ref (nothing ran) does not block a later verified click', () => {
    expect(criterionMet(open, [res({ type: 'click', target: { ref: 'e5' } }, 'not_applicable', undefined, false, 'STALE_REF'), clickLink()])).toBeDefined();
  });

  it('ResultVerifier.completesStep: criterion and results together', () => {
    const v = new ResultVerifier();
    expect(v.completesStep('Open the result "Synthetic Widget A"', [clickLink()])).toBeDefined();
    expect(v.completesStep('Open the result "Synthetic Widget A" and read it', [clickLink()])).toBeUndefined();
    expect(v.completesStep('Read the price and remember it as price', [clickLink()])).toBeUndefined();
  });
});
