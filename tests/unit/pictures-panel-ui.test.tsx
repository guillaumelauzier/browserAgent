/** The pictures card of the QA page (#350), jsdom over the real route and store. Synthetic pages and pictures. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { routeQaPicture } from '../../src/background/qaPictureRoutes';
import type { QaPictureRequest } from '../../src/shared/types/qaPictureMessages';
import { over, world, type World } from '../capabilityFixtures';

let w: World;
vi.mock('../../src/ui/api/client', () => ({ request: (r: QaPictureRequest) => routeQaPicture(r, w.pictures) }));
const { PicturesPanel } = await import('../../src/ui/components/qa/PicturesPanel');
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  w = await world();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});
const audit = async () => {
  const { ref } = await w.review(['/'], 'alpha', { watchSeconds: 2, pictures: { version: 'one' } }, w.runs, 'ux_audit');
  await w.runs.start(ref, 1);
  await w.until(ref.planId, (v) => over(v) && v.endedAt !== undefined);
};
const sees = (text: string) => vi.waitFor(async () => {
  await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  expect(host.textContent).toContain(text);
}, { timeout: 2_000 });
const show = async (key: string) => act(async () => root.render(<PicturesPanel key={key} />));
const click = async (label: string) => {
  const b = [...host.querySelectorAll('button')].find((x) => x.textContent!.startsWith(label));
  if (!b) throw new Error(`no button "${label}" in: ${host.textContent}`);
  await act(async () => b.click());
};

it('says how to get pictures, then shows a new one and approves exactly it', async () => {
  await show('a');
  await sees('No pictures. A full UX audit takes them');
  await audit();
  await show('b');
  await sees('1 to decide');
  await click(w.site('alpha'));
  await sees('There is no approved picture of this page');
  expect([...host.querySelectorAll('img')].map((i) => i.alt)).toEqual([`New picture of ${w.site('alpha')}`]);
  await click('Approve this picture');
  await sees('Approved. Later runs compare with this picture.');
  expect(host.textContent).not.toContain('to decide');
  expect((await w.pictures.list()).approved).toHaveLength(1);
});

it('shows old and new together; discarding keeps the approved one, and deleting asks first', async () => {
  await audit();
  const [first] = (await w.pictures.list()).waiting;
  await w.pictures.approve(first!.id, first!.digest, null);
  w.pages['/'] = { colour: [200, 0, 0] };
  await audit();
  await show('a');
  await sees('1 to decide');
  await click(w.site('alpha'));
  await sees('Replace the approved picture');
  expect([...host.querySelectorAll('img')].map((i) => i.alt.split(' ')[0])).toEqual(['Approved', 'New']);
  await click('Discard');
  await sees('The approved picture was not changed.');
  expect((await w.pictures.list()).approved[0]!.digest).toBe(first!.digest);

  const ask = vi.spyOn(globalThis, 'confirm').mockReturnValue(false);
  await click('Delete all pictures');
  expect((await w.pictures.list()).approved).toHaveLength(1);
  ask.mockReturnValue(true);
  await click('Delete all pictures');
  await sees('All pictures deleted.');
  expect((await w.pictures.list()).approved).toEqual([]);
});

it('says so when the picture was replaced since it was shown', async () => {
  await audit();
  await show('a');
  await sees('1 to decide');
  await click(w.site('alpha'));
  await sees('Approve this picture');
  const [p] = (await w.pictures.list()).waiting;
  await w.pictures.approve(p!.id, p!.digest, null);
  await click('Approve this picture');
  await sees('no longer stored');
});
