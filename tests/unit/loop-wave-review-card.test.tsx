// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const request = vi.hoisted(() => vi.fn());
vi.mock('../../src/ui/api/client', () => ({ request }));
const { WaveReviewCard } = await import('../../src/ui/components/loop/WaveReviewCard');
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  request.mockReset();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root.render(<WaveReviewCard loopId="loop1" />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const click = (label: string) => act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === label)!.click());

it('reads nothing until asked, then shows researcher text as text only and copies the questions', async () => {
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValue({ round: 2, at: 0, documents: [{ researcher: 'Gemini 1', name: 'Doc', state: 'read' }, { researcher: 'Gemini 2', name: 'Doc 2', state: 'unread', note: 'The document is in the trash.' }], counts: ['1 possible conflict'], openPoints: ['Gemini 1: "<img src=x onerror=alert(1)>"'], questions: ['Which is right?'], truncated: false });
  await click('Compare the latest documents');
  expect(request).toHaveBeenCalledWith({ type: 'loopReviewWave', id: 'loop1' });
  expect(host.textContent).toContain('Wave 2 · 1 of 2 documents read');
  expect(host.textContent).toContain('Gemini 2: The document is in the trash.');
  expect(host.querySelector('img')).toBeNull();
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await click('Copy questions');
  expect(writeText).toHaveBeenCalledWith('Which is right?');
  expect(host.querySelector('[role="status"]')?.textContent).toBe('Questions copied.');
});

it('shows why it could not compare', async () => {
  request.mockRejectedValue(new Error('No wave has a verified document yet.'));
  await click('Compare the latest documents');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('No wave has a verified document yet.');
});
