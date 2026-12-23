/** Content review panel (#353), jsdom. Synthetic pages; nothing is sent anywhere. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compareAudiences } from '../../src/qa/content/compare';
import type { ContentMap, EvaluationResult } from '../../src/qa/content/contract';
import { evaluate } from '../../src/qa/content/evaluate';
import type { ReviewerDecision } from '../../src/qa/content/reviewerDecision';
import { ContentReviewPanel } from '../../src/ui/components/qa/ContentReviewPanel';
import { OPS, SECURITY } from '../fixtures/qa/content/audiences';
import { mapOf, review } from '../fixtures/qa/content/calibrate';
import { GERMAN_PAGE, PAGES } from '../fixtures/qa/content/pages';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
let decisions: ReviewerDecision[];
const mount = () => {
  document.documentElement.innerHTML = '';
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
};
beforeEach(() => {
  decisions = [];
});
afterEach(() => act(() => root.unmount()));

const show = (map: ContentMap, results: EvaluationResult[], more: Partial<Parameters<typeof ContentReviewPanel>[0]> = {}) =>
  act(async () => root.render(<ContentReviewPanel map={map} results={results} decisions={decisions} onDecide={(d) => decisions.push(d)} now={() => 7} {...more} />));

function type(label: string, value: string, within: Element = host) {
  const field = [...within.querySelectorAll('label')].find((l) => l.textContent!.startsWith(label))!.querySelector('input, select, textarea')!;
  const proto = Object.getPrototypeOf(field) as object;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}

describe('ContentReviewPanel', () => {
  it('shows answers with their evidence, and saves an edit next to the original', async () => {
    const map = await mapOf(PAGES.ledger);
    const results = [await evaluate(map, OPS)];
    mount();
    await show(map, results);
    expect(host.textContent).toContain('Operations lead comparing tools (icp-3)');
    expect(host.textContent).toContain('other screen sizes were not checked');
    const card = host.querySelector('[data-testid="rec-topic-missing"]')!;
    const save = [...card.querySelectorAll('button')].find((b) => b.textContent === 'Save decision')!;
    act(() => save.click());
    expect(card.querySelector('[role="alert"]')!.textContent).toBe('Give a reason.');
    act(() => type('Your name', 'Synthetic Reviewer'));
    act(() => type('Decision', 'edit', card));
    act(() => type('Your text', 'Setup takes one call', card));
    act(() => type('Reason', 'Checked with the team', card));
    act(() => save.click());
    expect(decisions).toHaveLength(1);
    await show(map, results);
    expect(card.textContent).toContain('Edited by Synthetic Reviewer');
    expect(card.textContent).toContain('Setup takes one call');
    expect(card.textContent).toContain('[your usual setup time]');
  });

  it('compares two audiences', async () => {
    const map = await mapOf(PAGES.ledger);
    const [a, b] = [await review(map, OPS), await review(map, SECURITY)];
    const comparison = compareAudiences(map, { audience: OPS, evaluation: a }, { audience: SECURITY, evaluation: b });
    mount();
    await show(map, [{ ok: true, evaluation: a }, { ok: true, evaluation: b }], { comparison });
    expect(host.querySelectorAll('[data-testid="conflict"]')).toHaveLength(comparison.conflicts.length);
    expect(host.textContent).toContain(`goal: ${SECURITY.goals[0]!.text}`);
  });

  it('shows page markup as text', async () => {
    const map = await mapOf(PAGES.ledger.replace('Get paid 40% faster.', '&lt;img src=x onerror=alert(1)&gt; Get paid 40% faster.'));
    const results = [await evaluate(map, OPS)];
    mount();
    await show(map, results);
    expect(host.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(host.querySelector('img')).toBeNull();
  });

  it('says when a language is not supported and hides a review of another page', async () => {
    const german = await mapOf(GERMAN_PAGE);
    const refused = await evaluate(german, OPS);
    const other: EvaluationResult = { ok: true, evaluation: await review(await mapOf(PAGES.ledger), OPS) };
    mount();
    await show(german, [refused, other]);
    expect(host.textContent).toContain('Not supported');
    expect(host.textContent).toContain('does not match the page');
    expect(host.querySelector('[data-testid^="rec-"]')).toBeNull();
  });
});
