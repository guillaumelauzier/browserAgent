import { allSitesBuild, expect, FIXTURE, test } from './fixtures';
import { product } from './fixtures/qa-visual/pages';
import type { ProjectProfile } from '../../src/projects/types';

/** Pictures in the full UX audit (#350), from the panel to the approval on the QA page, in the built extension. */
test.use({ extPath: allSitesBuild() });

test('an audit takes a picture, the owner approves it, and a later change is found', async ({ context, panel, send }) => {
  test.setTimeout(90_000);
  let shown: 'approved' | 'covered' = 'approved';
  let minute = 10;
  const address = `${FIXTURE}/qa-visual/shop`;
  await context.route(address, (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: product(shown, `09:${minute++}:07`) }));
  const saved = await send<ProjectProfile>({
    type: 'projectSave', active: true,
    config: {
      name: 'Synthetic shop', roles: [], icp: [], worksheets: [], limits: { maxPages: 6, maxActions: 60, maxMinutes: 5, maxModelCalls: 0 },
      environments: [{ id: 'test', label: 'Test', kind: 'test', sites: [{ origin: FIXTURE }], excludedPaths: [], allow: ['observe', 'navigate', 'capture'] }],
    },
  });
  if (!saved.ok) throw new Error(saved.error.message);
  const page = await context.newPage();
  await page.goto(address);
  const tab = (name: string) => panel.getByRole('tab', { name, exact: true }).click();
  const audit = async () => {
    await tab('Workflows');
    await panel.getByLabel('Kind of run').selectOption('ux_audit');
    await panel.getByLabel('Pages to check').fill(address);
    await panel.getByLabel('Seconds per page').fill('1');
    if (!(await panel.getByLabel('Version of the site').isVisible())) await panel.getByText('Take a picture of each page and compare it').click();
    await panel.getByRole('button', { name: 'Review the plan' }).click();
    await expect(panel.getByTestId('capability-review')).toContainText('It approves none');
    await panel.getByRole('button', { name: 'Approve and start in the active tab' }).click();
    const run = panel.getByTestId('capability-run').first();
    await expect(panel.getByTestId('capability-review')).toBeHidden();
    await expect(run).toContainText('Finished', { timeout: 30_000 });
    return run;
  };

  await expect(await audit()).toContainText('waits for your approval on the QA page');
  await tab('QA');
  const pictures = panel.getByTestId('qa-pictures');
  await pictures.getByRole('button', { name: address }).click();
  const image = pictures.getByAltText(`New picture of ${address}`);
  await expect(image).toBeVisible();
  // The private fields and the clock are black, in the picture itself.
  await expect(pictures).toContainText('Black areas:');
  const black = await image.evaluate(async (el: HTMLImageElement) => {
    await el.decode();
    const c = new OffscreenCanvas(el.naturalWidth, el.naturalHeight).getContext('2d')!;
    c.drawImage(el, 0, 0);
    const { data } = c.getImageData(0, 0, el.naturalWidth, el.naturalHeight);
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (!data[i] && !data[i + 1] && !data[i + 2]) n++;
    return n;
  });
  expect(black).toBeGreaterThan(1_000);
  await pictures.getByRole('button', { name: 'Approve this picture' }).click();
  await expect(pictures).toContainText('Approved. Later runs compare with this picture.');

  // Another time on the clock is no difference.
  const same = await audit();
  await expect(same).not.toContainText('approved picture');

  shown = 'covered';
  await expect(await audit()).toContainText('Not met: The page looks like the approved picture');
  await tab('QA');
  await expect(pictures).toContainText('1 to decide');
  await pictures.getByRole('button', { name: address }).first().click();
  await expect(pictures.getByAltText(`Approved picture of ${address}`)).toBeVisible();
  await expect(pictures.getByRole('button', { name: 'Replace the approved picture' })).toBeVisible();
  await panel.setViewportSize({ width: 320, height: 800 });
  expect(await panel.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await pictures.getByRole('button', { name: 'Discard' }).click();
  await expect(pictures).toContainText('The approved picture was not changed.');
});
