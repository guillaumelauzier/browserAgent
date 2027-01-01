/** The approval card and tracker (#364). Synthetic application. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ApplicationRecord, PayloadReview } from '../../src/jobsearch/application/submission';
import { ApplicationReview, ApplicationTracker } from '../../src/ui/components/jobs/ApplicationReview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
beforeEach(() => { host = document.body.appendChild(document.createElement('div')); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const review = (over: Partial<PayloadReview> = {}): PayloadReview => ({
  fingerprint: 'f1', problems: [],
  payload: { jobKeys: ['job:a:1'], employer: 'Example Robotics', title: 'Data Engineer', requisitionId: 'REQ-12', destination: 'https://jobs.example.test/12', applicantEmail: 'ada@example.test', deadline: '2027-02-01',
    answers: [{ label: 'City', value: 'Zurich' }], documents: [{ field: 'CV', name: 'ada-cv.pdf', id: 'd', version: '3', sha256: 'a' }], declarations: [{ label: 'My answers are true', checked: true }] }, ...over,
});
const record: ApplicationRecord = { id: 'app-1', jobKeys: ['job:b:1'], employer: 'Example Robotics', title: 'Data Engineer', origins: [], status: 'uncertain', usedApprovals: [], history: [{ status: 'uncertain', at: 0, evidence: 'The result page could not be read.' }] };
const submit = () => host.querySelector<HTMLButtonElement>('button')!;
const box = (i: number) => host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')[i]!;

it('shows the whole application and enables Submit only for the payload that was ticked', () => {
  const onApprove = vi.fn();
  const show = (r: PayloadReview) => act(() => root.render(<ApplicationReview review={r} busy={false} onApprove={onApprove} />));
  show(review());
  for (const text of ['Data Engineer', 'Example Robotics', 'REQ-12', 'https://jobs.example.test/12', 'ada@example.test', 'Zurich', 'ada-cv.pdf, version 3', '☑ My answers are true', '2027-02-01']) expect(host.textContent).toContain(text);
  expect(submit().disabled).toBe(true);
  act(() => box(0).click());
  expect(submit().disabled).toBe(false);
  show(review({ fingerprint: 'f2' })); // an answer changed
  expect(submit().disabled).toBe(true);
  act(() => box(0).click());
  act(() => submit().click());
  expect(onApprove).toHaveBeenCalledExactlyOnceWith('f2', []);
  expect(submit().disabled).toBe(true);
});

it('blocks problems, and asks about an earlier application', () => {
  act(() => root.render(<ApplicationReview review={review({ problems: ['“Email” is required and empty.'] })} busy={false} onApprove={() => undefined} />));
  act(() => box(0).click());
  expect(submit().disabled).toBe(true);
  const onApprove = vi.fn();
  act(() => root.render(<ApplicationReview key="2" review={review()} busy={false} similar={[record]} onApprove={onApprove} />));
  act(() => box(1).click());
  expect(submit().disabled).toBe(true);
  act(() => box(0).click());
  act(() => submit().click());
  expect(onApprove).toHaveBeenCalledWith('f1', ['app-1']);
});

it('asks about earlier steps, for this payload only', () => {
  const onApprove = vi.fn();
  const show = (r: PayloadReview) => act(() => root.render(<ApplicationReview review={r} busy={false} earlierSteps onApprove={onApprove} />));
  show(review());
  expect(host.textContent).toContain('earlier steps of the form are not shown here');
  act(() => box(1).click());
  expect(submit().disabled).toBe(true);
  act(() => box(0).click());
  expect(submit().disabled).toBe(false);
  show(review({ fingerprint: 'f2' }));
  act(() => box(1).click());
  expect(submit().disabled).toBe(true);
});

it('records what the owner knows only with how they know it, and offers no way to reopen a confirmed one', () => {
  const onDecide = vi.fn();
  const onRemove = vi.fn();
  act(() => root.render(<ApplicationTracker busy={false} onCheck={() => undefined} onDecide={onDecide} onRemove={onRemove} records={[record]} />));
  const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name)!;
  const select = host.querySelector<HTMLSelectElement>('[aria-label="What happened"]')!;
  act(() => { select.value = 'not_sent'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(button('Save').disabled).toBe(true);
  act(() => {
    const input = host.querySelector<HTMLInputElement>('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'They told me by phone');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => button('Save').click());
  expect(onDecide).toHaveBeenCalledExactlyOnceWith('app-1', 'not_sent', 'They told me by phone');
  act(() => button('Remove').click());
  expect(onRemove).toHaveBeenCalledExactlyOnceWith(record);
  act(() => root.render(<ApplicationTracker busy={false} onCheck={() => undefined} onDecide={onDecide} onRemove={onRemove} records={[{ ...record, status: 'confirmed' }, { ...record, id: 'app-2', status: 'submitting' }]} />));
  expect([...host.querySelectorAll('[aria-label="What happened"] option')].map((o) => o.textContent)).toEqual(['What happened?', 'They declined', 'I withdrew it']);
  expect([...host.querySelectorAll('button')].filter((b) => b.textContent === 'Remove')).toHaveLength(1);
});

it('lists status and evidence, and offers a check only while the result is open', () => {
  const onCheck = vi.fn();
  act(() => root.render(<ApplicationTracker busy={false} onCheck={onCheck} records={[record, { ...record, id: 'app-2', status: 'confirmed' }]} />));
  expect(host.textContent).toContain('The result page could not be read.');
  expect(host.querySelectorAll('button')).toHaveLength(1);
  act(() => submit().click());
  expect(onCheck).toHaveBeenCalledWith('app-1');
});
