/** "Job sources" card of the Data tab (#341): names the path and explains the manual step. Synthetic vacancies. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobSources } from '../../src/ui/components/data/JobSources';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root.render(<JobSources />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const set = async (el: HTMLSelectElement | HTMLTextAreaElement, value: string) => {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLTextAreaElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
};
const pick = async (label: string) => {
  const select = host.querySelector('select')!;
  await set(select, [...select.options].find((o) => o.textContent === label)!.value);
};
const check = async (text: string) => {
  await set(host.querySelector('textarea')!, text);
  await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Check text')!.click());
};

describe('JobSources card', () => {
  it('lists the 20 sources; each action says why it is by hand and what to do', async () => {
    expect(host.querySelector('select')!.options).toHaveLength(20);
    await pick('Canada · Job Bank');
    const submit = host.querySelector('[data-action="submit_application"]')!.textContent!;
    expect(submit).toContain('By hand');
    expect(submit).toContain('has not reviewed Job Bank');
    expect(submit).toContain('submit the application yourself');
    expect(host.textContent).toContain('waiting for the owner');
    expect(host.textContent).toContain('not read yet');
    await pick('UAE · LinkedIn Jobs');
    expect(host.querySelectorAll('[data-action]')).toHaveLength(4);
    for (const li of host.querySelectorAll('[data-action]')) expect(li.textContent).toContain('manual-only');
    await pick('Canada · Eluta');
    expect(host.textContent).toContain('No official terms page found yet');
  });

  it('checks a pasted vacancy without rendering its markup or linking to it', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch');
    await check('<img src=x onerror=alert(1)>\nEmployer: Example Co\nLink: https://example.test/1');
    const status = host.querySelector('[role="status"]')!;
    expect(status.textContent).toContain('1 vacancy read. Not saved.');
    expect(status.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(status.textContent).toContain('the link is not on Indeed');
    expect(status.querySelector('img, a')).toBeNull();
    expect(fetched).not.toHaveBeenCalled();
    // A new source or text drops the earlier result.
    await pick('Canada · Job Bank');
    expect(host.querySelector('[role="status"]')).toBeNull();
    await check('Cook\nLink: javascript:alert(1)');
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('not a plain web address');
  });

  it('reads a chosen CSV file', async () => {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const f = { size: 30, text: async () => 'title,employer\nCook,Example Co\nBaker,Other Co\n' };
    Object.defineProperty(input, 'files', { value: [f] });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(host.querySelector('[role="status"]')!.textContent).toContain('2 vacancies read');
  });
});
