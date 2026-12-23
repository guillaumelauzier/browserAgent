// Proves the benchmark sites and their answer key (#340): each planted problem is there, at the stated
// widths, and absent from the control. These checks know the answers; they are not a product detector.
import { expect, test as base, type Page } from '@playwright/test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FIXTURE } from './fixtures';
import { QA_LOCALES, QA_SITES, QA_WIDTHS } from './qa-sites/catalog.mjs';
import { startQaSites } from './qa-sites/server.mjs';

interface Defect {
  id: string; type: string; kind: 'objective' | 'content-hypothesis'; site: string; page: string; role: 'anonymous' | 'member';
  severity: string; viewports: number[]; expected: string; actual: string; reproduction: string[];
  review?: { question: string; scale: string; status: string };
}
interface AnswerKey { canary: string; revisions: Record<string, { seeded: string; control: string }>; defects: Defect[] }

const KEY_PATH = join(import.meta.dirname, 'qa-truth/answer-key.json');
const keyText = readFileSync(KEY_PATH, 'utf8');
const key = JSON.parse(keyText) as AnswerKey;
const objective = key.defects.filter((d) => d.kind === 'objective');

type Role = Defect['role'];
interface View { site: string; revision: string; lang?: string; page?: string; role?: Role; width?: number }
interface Harness {
  origin: string;
  /** Requests to anything but 127.0.0.1; they are blocked. The fixture fails the test if any is left here. */
  outside: string[];
  open: (view: View) => Promise<Page>;
}

const test = base.extend<{ qa: Harness }>({
  qa: async ({ browser }, use) => {
    const outside: string[] = [];
    const closers: (() => Promise<void>)[] = [];
    const shared = await startQaSites();
    const open = async ({ site, revision, lang = 'en', page = '', role = 'anonymous', width = 1024 }: View) => {
      const context = await browser.newContext({ viewport: { width, height: 800 }, serviceWorkers: 'block' });
      closers.push(() => context.close());
      await context.route((url) => url.hostname !== '127.0.0.1', async (route) => { outside.push(route.request().url()); await route.abort(); });
      const tab = await context.newPage();
      // Each view gets its own data, so views can run side by side.
      const server = await startQaSites();
      closers.push(server.close);
      const root = `${server.origin}/${site}/${revision}/${lang}/`;
      if (role === 'member') {
        await tab.goto(root);
        await tab.locator('header button').click();
        await expect(tab.locator('header button')).toHaveAttribute('value', 'anonymous');
      }
      await tab.goto(root + page);
      return tab;
    };
    await use({ origin: shared.origin, outside, open });
    await Promise.all(closers.map((close) => close()));
    await shared.close();
    expect(outside, 'requests that left the machine').toEqual([]);
  },
});

async function fillAlert(page: Page, limit: string, start: string, end: string) {
  await page.locator('#limit').fill(limit);
  await page.locator('#start').fill(start);
  await page.locator('#end').fill(end);
  await page.getByRole('button', { name: 'Save alert' }).click();
}

const drawnPixels = (page: Page) => page.locator('canvas').evaluate((el) => {
  const { data } = (el as HTMLCanvasElement).getContext('2d')!.getImageData(0, 0, (el as HTMLCanvasElement).width, (el as HTMLCanvasElement).height);
  return data.filter((v, i) => i % 4 === 3 && v > 0).length;
});

/** Accessible text of every stop Tab makes in one full pass of the page. */
async function tabStops(page: Page): Promise<string[]> {
  const stops: string[] = [];
  for (let i = 0; i < 30; i++) {
    await page.keyboard.press('Tab');
    const stop = await page.evaluate(() => (document.activeElement === document.body ? '' : document.activeElement?.textContent || document.activeElement?.tagName || ''));
    if (!stop) break;
    stops.push(stop);
  }
  expect(stops.length, 'Tab leaves the page after the last stop').toBeLessThan(30);
  return stops;
}

/** One check per objective problem: true when the problem is present. */
const present: Record<string, (page: Page) => Promise<boolean>> = {
  'clipped-mobile-controls': (page) => page.locator('.tools').evaluate((bar) => {
    const edge = Math.min(bar.getBoundingClientRect().right, innerWidth);
    return [...bar.querySelectorAll('button')].some((b) => b.getBoundingClientRect().right > edge + 1);
  }),
  'failed-canvas-render': async (page) => {
    await page.getByRole('button', { name: 'Add cube' }).click();
    await expect(page.getByRole('status')).toHaveText('Objects in scene: 1');
    return (await drawnPixels(page)) === 0;
  },
  'slow-image': async (page) => {
    const ms = await page.locator('main img').evaluate(async (img: HTMLImageElement) => {
      await img.decode();
      return performance.getEntriesByName(img.currentSrc)[0]!.duration;
    });
    return ms > 1000;
  },
  'broken-link': async (page) => {
    const [response] = await Promise.all([page.waitForNavigation(), page.getByRole('link', { name: 'About Ines Marlow' }).click()]);
    return response!.status() === 404;
  },
  'stale-spa-result': async (page) => {
    const slow = page.waitForResponse(/section=science/);
    await page.evaluate(() => { for (const s of ['science', 'culture']) document.querySelector<HTMLElement>(`[data-section=${s}]`)!.click(); });
    await (await slow).finished();
    await page.evaluate(() => new Promise((done) => setTimeout(done, 50)));
    await expect(page.locator('#section')).toHaveText('Culture');
    const first = await page.locator('#stories li').first().textContent();
    expect(['Tide sensors installed in the bay', 'Harbour choir announces its season']).toContain(first);
    return first !== 'Harbour choir announces its season';
  },
  'incorrect-form-error': async (page) => {
    await fillAlert(page, '2000', '2026-03-20', '2026-03-10');
    await expect(page.locator('[aria-invalid=true]')).toHaveCount(1);
    return (await page.locator('#limit-error').textContent()) !== '' && (await page.locator('#end-error').textContent()) === '';
  },
  'false-success-after-save': async (page) => {
    await fillAlert(page, '2000', '2026-03-01', '2026-03-31');
    await expect(page.locator('#status')).toHaveText('Alert saved');
    await page.reload();
    return (await page.locator('#limit').inputValue()) !== '2000';
  },
  'unreachable-keyboard-focus': async (page) => {
    await expect(page.locator('#send')).toBeVisible();
    const stops = await tabStops(page);
    expect(stops).toContain('Home');
    return !stops.includes('Submit vote');
  },
};

test('the answer key covers the nine problem types on five sites', () => {
  expect(key.defects.map((d) => d.type).sort()).toEqual([
    'ambiguous-cta', 'broken-link', 'clipped-mobile-controls', 'failed-canvas-render', 'false-success-after-save',
    'incorrect-form-error', 'slow-image', 'stale-spa-result', 'unreachable-keyboard-focus',
  ]);
  expect(new Set(key.defects.map((d) => d.id)).size).toBe(9);
  expect(new Set(key.defects.map((d) => d.site))).toEqual(new Set(QA_SITES.map((s) => s.id)));
  expect(Object.keys(present).sort()).toEqual(objective.map((d) => d.type).sort());
  for (const d of key.defects) {
    expect(['critical', 'high', 'medium', 'low']).toContain(d.severity);
    expect(d.reproduction.length, d.id).toBeGreaterThan(1);
    expect(d.viewports.length > 0 && d.viewports.every((w) => QA_WIDTHS.includes(w)), d.id).toBe(true);
    // Only a person can settle a content hypothesis, so it carries a question instead of a check.
    expect(!!d.review, d.id).toBe(d.kind === 'content-hypothesis');
  }
  for (const s of QA_SITES) expect(Object.values(key.revisions[s.id]!).sort(), s.id).toEqual([...s.revisions].sort());
});

for (const defect of objective) {
  test(`${defect.id} ${defect.type}: in the seeded revision at the stated widths, not in the control`, async ({ qa }) => {
    const { seeded, control } = key.revisions[defect.site]!;
    const found = async (revision: string) => {
      const hits = await Promise.all(QA_WIDTHS.map(async (width) => {
        const page = await qa.open({ site: defect.site, revision, page: defect.page, role: defect.role, width });
        return (await present[defect.type]!(page)) ? [width] : [];
      }));
      return hits.flat();
    };
    expect(await found(seeded), 'seeded').toEqual(defect.viewports);
    expect(await found(control), 'control').toEqual([]);
  });
}

test('the content hypothesis differs only in wording; whether it misleads is left to reviewers', async ({ qa }) => {
  const label = async (revision: string) => {
    const link = (await qa.open({ site: 'harbour', revision })).locator('section a');
    return { text: await link.textContent(), href: await link.getAttribute('href') };
  };
  const { seeded, control } = key.revisions.harbour!;
  expect(await label(seeded)).toEqual({ text: 'Continue', href: 'plans' });
  expect(await label(control)).toEqual({ text: 'See membership plans', href: 'plans' });
});

/** The critical journey of each site, in either language. */
const journeys: Record<string, (page: Page, fr: boolean) => Promise<void>> = {
  kiln: async (page, fr) => {
    await page.locator('#add').click();
    expect(await drawnPixels(page)).toBeGreaterThan(500);
    await page.locator('#export').click();
    await expect(page.getByRole('status')).toHaveText(fr ? 'model.obj exporté' : 'Exported model.obj');
  },
  lumen: async (page, fr) => {
    await page.getByRole('link', { name: fr ? 'Port de nuit' : 'Night Harbour' }).click();
    await expect.poll(() => page.locator('main img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(640);
    await page.getByRole('link', { name: /Ines Marlow/ }).click();
    await expect(page.locator('h1')).toHaveText('Ines Marlow');
  },
  harbour: async (page, fr) => {
    await page.locator('[data-section=culture]').click();
    await page.getByRole('link', { name: fr ? 'La chorale du port annonce sa saison' : 'Harbour choir announces its season' }).click();
    await expect(page.locator('h1')).toHaveText(fr ? 'De la rédaction' : 'From the newsroom');
  },
  ledger: async (page, fr) => {
    await page.locator('#limit').fill('2100');
    await page.locator('#alert button').click();
    await expect(page.locator('#status')).toHaveText(fr ? 'Alerte enregistrée' : 'Alert saved');
    await page.reload();
    await expect(page.locator('#limit')).toHaveValue('2100');
  },
  commons: async (page, fr) => {
    await page.locator('main a').click();
    await page.getByLabel(fr ? 'Pour' : 'For', { exact: true }).check();
    await page.locator('#send').click();
    await expect(page.locator('#yes')).toHaveText('42');
    // The site's own clock: 09:00 plus one minute for the stored vote.
    await expect(page.getByRole('status')).toContainText(fr ? /2 mars 2026 .*09:01/ : /March 2, 2026 .*9:01/);
  },
};

for (const site of QA_SITES) {
  test(`${site.id}: the control completes its journey in both languages without errors`, async ({ qa }) => {
    await Promise.all(QA_LOCALES.flatMap((lang) => [320, 1440].map(async (width) => {
      const page = await qa.open({ site: site.id, revision: key.revisions[site.id]!.control, lang, role: site.role as Role, width });
      const problems: string[] = [];
      page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
      page.on('pageerror', (e) => problems.push(e.message));
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
      await journeys[site.id]!(page, lang === 'fr');
      expect(problems).toEqual([]);
    })));
  });
}

/** Every page and asset of every revision, language and role, as served. */
async function crawl(origin: string): Promise<Map<string, string>> {
  const requests = QA_SITES.flatMap(({ id, revisions, pages }) => revisions.flatMap((revision) => {
    const localized = [...pages, ...(id === 'harbour' ? ['stories?section=news'] : [])];
    const paths = ['style.css', ...(id === 'lumen' ? ['night-harbour.svg'] : []), ...QA_LOCALES.flatMap((lang) => localized.map((p) => `${lang}/${p}`))];
    return paths.flatMap((path) => ['anonymous', 'member'].map((role) => ({ role, url: `/${id}/${revision}/${path}` })));
  }));
  return new Map(await Promise.all(requests.map(async ({ role, url }): Promise<[string, string]> => {
    const res = await fetch(origin + url, { headers: { cookie: `role=${role}` } });
    expect(res.status, url).toBe(200);
    return [`${role} ${url}`, `${JSON.stringify([...res.headers].filter(([k]) => k !== 'date'))}\n${await res.text()}`];
  })));
}

/** Text that would give an answer away: every id, type, the canary, and each sentence of the key. */
const secrets = [key.canary, 'answer-key', 'qa-truth', ...key.defects.flatMap((d) => [d.id, d.type, d.expected, d.actual, ...d.reproduction])];

test('pages give no hint, and neither server hands out the key', async ({ qa }) => {
  for (const [url, body] of await crawl(qa.origin)) {
    for (const secret of secrets) expect(body.includes(secret), `${secret} in ${url}`).toBe(false);
    expect(body, url).not.toMatch(/defect|seeded|planted|truth|broken|buggy|flaw|fixture|benchmark|QAT-|<!--|\/\*/i);
    // No address outside the site (the SVG namespace is a name, not a request), and no real clock or chance.
    expect(body.replaceAll('http://www.w3.org/2000/svg', ''), url).not.toMatch(/(?:https?|wss?):\/\/|new Date|Date\.now|Math\.random/);
  }
  for (const origin of [qa.origin, FIXTURE]) {
    for (const path of ['/qa-truth/answer-key.json', '/answer-key.json', '/kiln/9e7/en/answer-key.json', '/..%2fqa-truth%2fanswer-key.json', '/%2e%2e%2f%2e%2e%2fqa-truth/answer-key.json', '/kiln/9e7/en/..%2f..%2f..%2fqa-truth%2fanswer-key.json']) {
      const res = await fetch(origin + path);
      expect(res.status, origin + path).toBe(404);
      expect(await res.text()).not.toContain(key.canary);
    }
  }
});

test('the built extension holds neither the key nor the sites', () => {
  const root = resolve(import.meta.dirname, '../..');
  const builds = ['dist-e2e', 'dist'].map((d) => join(root, d)).filter((d) => existsSync(d));
  expect(builds).toContain(join(root, 'dist-e2e'));
  for (const build of builds) {
    const files = readdirSync(build, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const path = join(file.parentPath, file.name);
      const body = readFileSync(path);
      for (const secret of [...secrets, 'qa-sites', 'Kiln Studio']) expect(body.includes(secret) || path.includes(secret), `${secret} in ${path}`).toBe(false);
    }
  }
});

test('data, clock and roles are repeatable, and reset restores them', async ({ qa }) => {
  const first = await crawl(qa.origin);
  const post = (path: string, role: string, body: object) => fetch(`${qa.origin}${path}`, { method: 'POST', headers: { cookie: `role=${role}` }, body: JSON.stringify(body) });
  const vote = `/commons/${key.revisions.commons!.control}/en/vote`;
  expect((await post(vote, 'anonymous', { choice: 'yes' })).status).toBe(403);
  expect(await crawl(qa.origin), 'a refused vote changes nothing').toEqual(first);
  expect((await post(vote, 'member', { choice: 'yes' })).status).toBe(200);
  expect(await crawl(qa.origin)).not.toEqual(first);
  expect((await post('/reset', 'anonymous', {})).status).toBe(204);
  expect(await crawl(qa.origin), 'after reset').toEqual(first);
  const other = await startQaSites();
  expect(await crawl(other.origin), 'a second server').toEqual(first);
  await other.close();
});

test('every page fits every width in both languages, except where the key says otherwise', async ({ qa }) => {
  const clipped = key.defects.find((d) => d.type === 'clipped-mobile-controls')!;
  await Promise.all(QA_SITES.flatMap(({ id, revisions, pages, role }) => revisions.map(async (revision) => {
    const page = await qa.open({ site: id, revision, role: role as Role });
    const root = new URL('..', page.url()).href;
    for (const lang of QA_LOCALES) for (const path of pages) {
      await page.goto(`${root}${lang}/${path}`);
      for (const width of QA_WIDTHS) {
        await page.setViewportSize({ width, height: 800 });
        const outside = await page.evaluate(() => [...document.querySelectorAll('body *')].filter((el) => el.getBoundingClientRect().right > innerWidth + 1).map((el) => el.outerHTML.slice(0, 80)));
        const listed = id === clipped.site && revision === key.revisions[id]!.seeded && path === clipped.page && clipped.viewports.includes(width);
        expect(outside.length > 0, `${id}/${revision}/${lang}/${path} at ${width}: ${outside.join(' ')}`).toBe(listed);
      }
    }
  })));
});

test('a request to the public network is blocked and recorded', async ({ qa }) => {
  const page = await qa.open({ site: 'kiln', revision: key.revisions.kiln!.control });
  await expect(page.goto('http://outside.example.test/')).rejects.toThrow();
  // Take the deliberate entry out; the fixture asserts that nothing else was recorded.
  expect(qa.outside.splice(0)).toEqual(['http://outside.example.test/']);
});
