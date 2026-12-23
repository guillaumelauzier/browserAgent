import { afterEach, expect, it, vi } from 'vitest';
import { DIALOG_LABELS, readContactDialog, readSelectedProfile } from '../../src/browser/selectedProfile';
import type { TabsPort } from '../../src/browser/tabs/TabManager';
import type { ProfileRead } from '../../src/crm/selectedReview';
import { cardPage, MATRIX_PAGES, MATRIX_READS, matrixUrl, missingPage, summary, type CardOptions } from '../fixtures/contactCards';
import { readInDom } from '../fixtures/contactCardDom';

const url = 'https://www.linkedin.com/in/synthetic-example';
function harness(granted = true, current = url, active = false) {
  const tabs = {
    open: vi.fn(async () => ({ id: 12 })),
    get: vi.fn(async () => ({ id: 12, url: current, status: 'complete', active })),
    close: vi.fn(async () => undefined),
  };
  const evidence: ProfileRead = { status: 'complete', url, professional: '', email: { outcome: 'absent' }, phone: { outcome: 'absent' } };
  const executeScript = vi.fn(async () => [{ result: evidence }]);
  const onUpdated = { addListener: vi.fn(), removeListener: vi.fn() };
  vi.stubGlobal('chrome', { tabs: { onUpdated }, permissions: { contains: async () => granted }, scripting: { executeScript } });
  const read = (input = url, allowed = true) => readSelectedProfile(tabs as unknown as TabsPort, input, async () => allowed);
  return { tabs, executeScript, read, evidence, onUpdated };
}
afterEach(() => vi.unstubAllGlobals());

it('only opens a normalized, permitted selection and closes its own inactive tab', async () => {
  const { tabs, read, executeScript, evidence, onUpdated } = harness();
  const refused = { status: 'inconclusive', reason: 'not_permitted' };
  expect(await read(url, false)).toEqual(refused);
  expect(await read(url + '/details')).toEqual(refused);
  expect(await read('https://example.test/in/synthetic-example')).toEqual(refused);
  expect(tabs.open).not.toHaveBeenCalled();
  expect(await read()).toEqual(evidence);
  expect(tabs.open).toHaveBeenCalledWith(url, false, { makeWorking: false });
  expect(executeScript).toHaveBeenCalledWith({
    target: { tabId: 12 }, world: 'ISOLATED', func: readContactDialog, args: [{ slug: 'synthetic-example', labels: DIALOG_LABELS }],
  });
  expect(onUpdated.removeListener).toHaveBeenCalledWith(onUpdated.addListener.mock.calls[0]![0]);
  expect(tabs.close).toHaveBeenCalledWith(12);
});

it('does not open a tab without host permission', async () => {
  const { tabs, read } = harness(false);
  expect(await read()).toEqual({ status: 'inconclusive', reason: 'not_permitted' });
  expect(tabs.open).not.toHaveBeenCalled();
});

it.each([
  [url + '-other', false, 'wrong_profile'], ['https://example.test', false, 'wrong_profile'], [url, true, 'interrupted'],
  ['https://www.linkedin.com/authwall?x=1', false, 'login_wall'], ['https://www.linkedin.com/checkpoint/challenge', false, 'challenge'],
  ['https://example.test/login', false, 'wrong_profile'],
] as const)(
  'leaves a redirected or owner-activated tab alone (%s, %s)', async (current, active, reason) => {
    const { read, executeScript, tabs } = harness(true, current, active);
    expect(await read()).toEqual({ status: 'inconclusive', reason });
    expect(executeScript).not.toHaveBeenCalled();
    expect(tabs.close).not.toHaveBeenCalled();
  },
);

it('reads as soon as the tab reports it is ready, without waiting for the timer', async () => {
  const { tabs, read, evidence, onUpdated } = harness();
  let ready = false;
  tabs.get.mockImplementation(async () => ({ id: 12, url, status: ready ? 'complete' : 'loading', active: false }));
  vi.useFakeTimers();
  try {
    const result = read();
    await vi.waitFor(() => expect(tabs.get).toHaveBeenCalled());
    ready = true;
    onUpdated.addListener.mock.calls[0]![0]();
    expect(await result).toEqual(evidence);
  } finally { vi.useRealTimers(); }
});

it.each(MATRIX_PAGES.map((html, i) => [i, html] as const))('matrix profile %i', async (i, html) => {
  expect(summary(await readInDom(matrixUrl(i), html))).toEqual(MATRIX_READS[i]);
});

const both = { email: 'a@example.test', phone: '+1 202 555 0100' };
const footer = '<h3>Connected since</h3><p>Jan 1, 2020</p>';
const card = (o: CardOptions, speed = 20) => readInDom(url, cardPage(url, o), speed);

it.each<[string, CardOptions, string, string?, string?]>([
  // Labels outside the tables, or from two of them, never count as absence.
  ['another language', { title: 'Información de contacto' }, 'unknown_labels'],
  ['an unknown section', { sections: '<h3>Pager</h3><p>none</p>' }, 'unknown_labels'],
  ['mixed languages', { sections: '<h3>Téléphone</h3><p>+1 202 555 0100</p>' }, 'unknown_labels'],
  ['mixed languages without headings', { sections: '<p>Telefon</p><p>+1 202 555 0100</p>' }, 'unknown_labels'],
  // Fields.
  ['an unlabelled number', { sections: '<p>+1 202 555 0100</p>' }, 'unclear_fields', 'absent', 'ambiguous'],
  ['an unlabelled address', { sections: '<p>a@example.test</p>' }, 'unclear_fields', 'ambiguous', 'absent'],
  ['two emails', { sections: '<h3>Email</h3><p>a@example.test</p><p>b@example.test</p>' }, 'unclear_fields', 'ambiguous', 'absent'],
  ['a repeated label', { sections: '<h3>Phone</h3><p>+1 202 555 0100</p><h3>Phone</h3><p>+1 202 555 0101</p>' }, 'unclear_fields', 'absent', 'ambiguous'],
  ['a link to another address', { sections: '<h3>Email</h3><p><a href="mailto:b@example.test">a@example.test</a></p>' }, 'unclear_fields', 'ambiguous', 'absent'],
  // A visibility note leaves the other missing field in doubt too.
  ['a hidden value', { sections: '<h3>Email</h3><p>Only visible to close contacts</p>' }, 'unclear_fields', 'inaccessible', 'inaccessible'],
  ['a masked value', { sections: '<h3>Phone</h3><p>+1 *** *** 00</p>' }, 'unclear_fields', 'absent', 'inaccessible'],
  ['a label without a value', { sections: '<h3>Email</h3><h3>Phone</h3><p>+1 202 555 0100</p>' }, 'unclear_fields', 'incomplete', 'present'],
  // Whole page.
  ['no footer', { ...both, footer: '' }, 'timeout', 'present', 'present'],
  ['no footer and no fields', { footer: '' }, 'timeout', 'incomplete', 'incomplete'],
  ['an endless load', { fillAfterMs: 60_000 }, 'timeout', 'incomplete', 'incomplete'],
  ['a provider error', { sections: '<p>Something went wrong. Try again.</p>' }, 'provider_error'],
  ['a French provider error', { language: 'fr', sections: '<p>Une erreur s’est produite</p>' }, 'provider_error'],
])('%s is inconclusive', async (_name, options, reason, email, phone) => {
  expect(await card(options)).toEqual({ status: 'inconclusive', reason, ...(email && { email }), ...(phone && { phone }) });
});

it('waits for a value that arrives after its label and the footer', async () => {
  const html = cardPage(url, { sections: '<h3>Email</h3><p id="late"></p>' })
    .replace('<template>', '<script>setTimeout(() => { document.querySelector("dialog #late").textContent = "a@example.test"; }, 800)</script><template>');
  expect(summary(await readInDom(url, html, 4))).toEqual(['complete', 'a@example.test', 'absent']);
});

it('an error, a second profile or a private profile is not a missing profile', async () => {
  const page = (main: string) => readInDom(url, '<!doctype html><main>' + main + '</main>', 20);
  expect(await page('<h1>Something went wrong</h1>')).toMatchObject({ status: 'inconclusive', reason: 'provider_error' });
  expect(await page('<h1>This profile is private</h1>')).toMatchObject({ status: 'inconclusive', reason: 'timeout' });
  expect(await page('<h1>Page not found</h1><h2>Example</h2>')).toMatchObject({ status: 'inconclusive', reason: 'timeout' });
  expect(await readInDom(url, missingPage('de'), 20)).toEqual({ status: 'not_found', url });
  expect(await card({ sections: footer })).toMatchObject({ status: 'inconclusive', reason: 'ambiguous_page' });
});
