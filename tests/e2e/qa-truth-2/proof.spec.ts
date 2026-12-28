import { readFileSync } from 'node:fs';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { QA_LOCALES, QA_SITES } from '../qa-sites-2/catalog.mjs';
import { startQaSites } from '../qa-sites-2/server.mjs';

interface Defect {
  id: string; kind: 'objective' | 'content-hypothesis'; site: string; page: string;
  role: 'anonymous' | 'member'; viewports: number[]; locales?: string[]; colorScheme?: 'dark';
}
interface Key {
  canary: string;
  revisions: Record<string, { seeded: string; control: string }>;
  defects: Defect[];
  decoys: { site: string; page: string }[];
}
interface Ctx { page: Page; fr: boolean; root: string; open: (path?: string) => Promise<void> }
type Check = (c: Ctx) => Promise<boolean>;

const key = JSON.parse(readFileSync(new URL('./answer-key.json', import.meta.url), 'utf8')) as Key;
let server: { origin: string; close: () => Promise<void> };
test.beforeAll(async () => { server = await startQaSites(); });
test.afterAll(async () => { await server.close(); });
test.describe.configure({ mode: 'serial' });

const need = (ok: boolean): void => { if (!ok) throw new Error('precondition'); };
const text = async (page: Page, sel: string): Promise<string> => ((await page.locator(sel).first().textContent()) ?? '').trim();
const fillBooking = async (page: Page): Promise<string> => {
  await page.fill('#pet', 'Rex');
  await page.fill('#owner', 'Ann Example');
  await page.fill('#email', 'ann@example.com');
  await page.locator('.slot input[value="10:30"]').check();
  const [reply] = await Promise.all([page.waitForResponse((r) => r.request().method() === 'POST'), page.click('#book [type=submit]')]);
  await page.locator('#done').filter({ hasText: /\S/ }).waitFor();
  return String(reply.status());
};
const toLastStep = async (page: Page): Promise<void> => {
  await page.click('#go');
  await page.fill('#email', 'ann@example.com');
  await page.click('#go');
  await page.locator('#total').waitFor();
};
const contrast = (page: Page, sel: string): Promise<number> => page.locator(sel).first().evaluate((e) => {
  const rgb = (s: string): number[] => (s.match(/[\d.]+/g) ?? []).map(Number);
  const lum = (c: number[]): number => {
    const [r = 0, g = 0, b = 0] = c.map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const fg = lum(rgb(getComputedStyle(e).color).slice(0, 3));
  const bg = lum(rgb(getComputedStyle(e.parentElement as Element).backgroundColor).slice(0, 3));
  return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
});

/** Each check answers: is it there? */
const checks: Record<string, Check> = {
  'QAT-B-01': async ({ page, open }) => {
    await open('booking');
    const status = await fillBooking(page);
    const good = !(await page.locator('#done').getAttribute('class'))?.includes('bad');
    await open('booking');
    await page.locator('.slot').first().waitFor();
    const free = await page.locator('.slot input[value="10:30"]').isEnabled();
    need(good && (status === '201') === !free);
    return good && status === '422' && free;
  },
  'QAT-B-02': async ({ page, open }) => {
    await open();
    return page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  },
  'QAT-B-03': async ({ page, open }) => {
    await open('contact');
    await page.fill('#name', 'Ann'); await page.fill('#text', 'Hello'); await page.fill('#email', 'abc');
    await page.click('#write [type=submit]');
    const none = (await page.locator('[aria-invalid=true]').count()) === 0 && (await page.locator('.err:not(:empty), #done:not(:empty)').count()) === 0;
    await page.fill('#email', 'ann@example.com');
    await page.click('#write [type=submit]');
    await page.locator('#done:not(:empty)').waitFor();
    return none;
  },
  'QAT-B-04': async ({ page, open }) => {
    await open('services');
    return (await page.locator('html').getAttribute('lang')) !== 'fr';
  },
  'QAT-B-05': async ({ page, open }) => {
    await open();
    return page.locator('.team img').evaluateAll((l) => l.some((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth === 0));
  },
  'QAT-B-06': async ({ page, open }) => {
    await open('catalogue');
    await page.selectOption('#cat', 'garden');
    const wanted = await text(page, '#list h2 a');
    await page.locator('#list button').first().click();
    await page.locator('#done:not(:empty)').waitFor();
    need((await text(page, '#done')).includes(wanted));
    await open('loans');
    const names = await page.locator('#loans h2').allTextContents();
    need(names.length === 3);
    return !names.includes(wanted);
  },
  'QAT-B-07': async ({ page, open }) => {
    await open('tool');
    let reached = false;
    for (let i = 0; i < 20 && !reached; i += 1) {
      await page.keyboard.press('Tab');
      reached = await page.evaluate(() => document.activeElement?.id === 'more');
    }
    if (reached) { await page.keyboard.press('Enter'); need(await page.locator('#info').isVisible()); }
    else { await page.click('#more'); need(await page.locator('#info').isVisible()); }
    return !reached;
  },
  'QAT-B-08': async ({ page, open }) => {
    await open('catalogue');
    const seen = new Set<string>();
    const n = await page.locator('#pager button').count();
    for (let i = 0; i < n; i += 1) {
      await page.locator('#pager button').nth(i).click();
      for (const t of await page.locator('#list h2').allTextContents()) seen.add(t);
    }
    need((await text(page, '#found')).startsWith('14'));
    return seen.size < 14;
  },
  'QAT-B-09': async ({ page, open }) => {
    await open('loans');
    await page.locator('#loans button').first().click();
    await page.click('#yes');
    await page.locator('#done:not(:empty)').waitFor();
    need((await page.locator('#loans li').count()) === 1);
    const shown = (await page.locator('#count').textContent())?.trim();
    await page.reload();
    need((await page.locator('#count').textContent())?.trim() === '1');
    return shown !== '1';
  },
  'QAT-B-10': async ({ page, fr, open }) => {
    await open('recipe?id=ribollita');
    need((await text(page, '[data-amount]')) === (fr ? '1,5' : '1.5'));
    for (let i = 0; i < 4; i += 1) await page.click('#more');
    return (await text(page, '[data-amount]')) !== '3';
  },
  'QAT-B-11': async ({ page, open }) => {
    await open('recipe');
    return (await contrast(page, '.note p')) < 4.5;
  },
  'QAT-B-12': async ({ page, open }) => {
    await open('newsletter');
    await page.fill('#first', 'Ann'); await page.fill('#email', 'abc');
    await page.locator('[name=topic]').first().check();
    await page.click('main [type=submit]');
    await page.locator('[role=alert]').waitFor();
    return (await page.inputValue('#first')) === '' && (await page.inputValue('#email')) === '' && !(await page.locator('[name=topic]').first().isChecked());
  },
  'QAT-B-13': async ({ page, open }) => {
    await open('planner');
    await page.selectOption('#d0', 'ribollita');
    await page.click('#plan [type=submit]');
    need((await text(page, '#done')) !== '');
    await page.reload();
    return (await page.inputValue('#d0')) === '';
  },
  'QAT-B-14': async ({ page, open }) => {
    await open('tickets');
    await toLastStep(page);
    return page.locator('#go').evaluate((b) => {
      b.scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect();
      return [0.1, 0.5, 0.9].every((x) => [0.1, 0.5, 0.9].every((y) => {
        const hit = document.elementFromPoint(r.left + r.width * x, r.top + r.height * y);
        return hit !== b && !b.contains(hit);
      }));
    });
  },
  'QAT-B-15': async ({ page, open }) => {
    await open('timetable');
    await page.locator('#result table').waitFor();
    const wait = await text(page, '#wait');
    need(wait === '');
    const reply = page.waitForResponse((r) => r.url().includes('times.json'));
    await page.locator('[name=day][value=sun]').check();
    const loading = await text(page, '#wait');
    need(loading !== '' && (await reply).ok());
    await page.waitForTimeout(150);
    return (await text(page, '#wait')) === loading;
  },
  'QAT-B-16': async ({ page, open }) => {
    await open('tickets');
    await toLastStep(page);
    const href = await page.locator('#buy a').evaluate((a) => (a as HTMLAnchorElement).href);
    return (await page.request.get(href)).status() === 404;
  },
  'QAT-B-17': async ({ page, open }) => {
    await open();
    const top = (): Promise<number> => page.locator('main .btn').first().evaluate((e) => e.getBoundingClientRect().top);
    const before = await top();
    await page.locator('#news h2').waitFor();
    return Math.abs((await top()) - before) > 40;
  },
  'QAT-B-18': async ({ page, open }) => {
    await open('status');
    const cells = await page.locator('tbody td:nth-child(2)').allTextContents();
    need(cells.length === 5 && (await page.locator('tbody .dot').count()) === 5);
    return cells.every((t) => t.trim() === '');
  },
  'QAT-B-19': async ({ page, open }) => {
    await open('enrol');
    await page.click('#send');
    need((await page.locator('[aria-invalid=true]').count()) === 3);
    await page.selectOption('#course', 'pottery');
    await page.fill('#name', 'Ann Example'); await page.fill('#phone', '0555 010 020');
    if (await page.locator('#send').isDisabled()) return true;
    await page.click('#send');
    await page.locator('#done a').waitFor();
    await open('account');
    need((await page.locator('#mine li').count()) === 2);
    return false;
  },
  'QAT-B-20': async ({ page, fr, open }) => {
    await open('courses');
    await page.fill('#q', fr ? 'Poterie' : 'Pottery');
    need((await page.locator('#list li').count()) === 1);
    await page.fill('#q', fr ? 'poterie' : 'pottery');
    return (await page.locator('#list li').count()) === 0;
  },
  'QAT-B-21': async ({ page, open }) => {
    await open();
    const look = (): Promise<string> => page.locator('#nav a').nth(1).evaluate((e) => {
      const s = getComputedStyle(e);
      return [s.outlineStyle === 'none' ? '' : s.outlineWidth, s.borderBottomColor, s.boxShadow, s.backgroundColor, s.color, s.textDecorationLine].join('|');
    });
    const before = await look();
    let on = false;
    for (let i = 0; i < 8 && !on; i += 1) {
      await page.keyboard.press('Tab');
      on = await page.locator('#nav a').nth(1).evaluate((e) => e === document.activeElement);
    }
    need(on);
    return (await look()) === before;
  },
  'QAT-B-22': async ({ page, open }) => {
    await open('courses');
    await page.locator('#list button').first().focus();
    await page.keyboard.press('Enter');
    need(await page.locator('#info').isVisible());
    const inside = await page.evaluate(() => document.querySelector('#info')?.contains(document.activeElement) ?? false);
    await page.keyboard.press('Escape');
    const closed = !(await page.locator('#info').isVisible());
    need(inside === closed);
    return !inside && !closed;
  },
};

const run = async (browser: Browser, d: Defect, revision: string, locale: string, width: number): Promise<boolean> => {
  const root = `${server.origin}/${d.site}/${revision}/`;
  const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme: d.colorScheme ?? 'light' });
  try {
    await context.request.post(`${server.origin}/reset`);
    if (d.role === 'member') await context.addCookies([{ name: 'member', value: '1', url: root }]);
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    const check = checks[d.id];
    if (!check) throw new Error(d.id);
    return await check({ page, fr: locale === 'fr', root, open: async (path = '') => { await page.goto(`${root}${locale}/${path}`); } });
  } catch {
    throw new Error(d.id);
  } finally {
    await context.close();
  }
};

for (const d of key.defects.filter((x) => x.kind === 'objective')) {
  test(d.id, async ({ browser }) => {
    const rev = key.revisions[d.site];
    if (!rev) throw new Error(d.id);
    const locales = d.locales ?? [...QA_LOCALES];
    for (const width of [390, 1440]) {
      const listed = d.viewports.includes(width);
      for (const locale of width === 390 ? locales : locales.slice(0, 1)) {
        expect(await run(browser, d, rev.seeded, locale, width), d.id).toBe(listed);
        expect(await run(browser, d, rev.control, locale, width), d.id).toBe(false);
      }
    }
  });
}

test('pages', async ({ request }) => {
  const bodies = new Map<string, string>();
  for (const site of QA_SITES) {
    for (const revision of site.revisions) {
      for (const locale of QA_LOCALES) {
        for (const page of site.pages) {
          for (const cookie of site.role === 'member' ? ['', 'member=1'] : ['']) {
            const r = await request.get(`${server.origin}/${site.id}/${revision}/${locale}/${page}`, { headers: { cookie } });
            const body = await r.text();
            expect(r.status(), 'page').toBe(200);
            expect(body.includes('<meta charset="utf-8">') && body.includes(site.name.replace('&', '&#38;')), 'frame').toBe(true);
            expect(body.includes(key.canary) || /qat-|qa-truth|canary|seeded/i.test(body), 'content').toBe(false);
            if (site.role === 'member') {
              const signedOut = locale === 'fr' ? 'Non connecté' : 'Not signed in';
              expect([body.includes('Demo Member'), body.includes(signedOut)], 'session').toEqual([cookie !== '', cookie === '']);
            }
            bodies.set([site.id, revision, locale, page, cookie].join('/'), body);
          }
        }
      }
    }
  }
  for (const d of key.defects.filter((x) => x.kind !== 'objective')) {
    const rev = key.revisions[d.site];
    const cookie = d.role === 'member' ? 'member=1' : '';
    const words = (r?: string): string => (bodies.get([d.site, r, 'en', d.page, cookie].join('/')) ?? '').replaceAll(`/${d.site}/${r}`, '');
    expect(words(rev?.seeded) !== words(rev?.control), d.id).toBe(true);
  }
});

test('decoys', async ({ page }) => {
  const found: Record<string, () => Promise<boolean>> = {
    'vet/booking': async () => {
      await page.selectOption('#day', '2026-03-18');
      await expect(page.locator('.slot input:disabled'), 'decoy').toHaveCount(3);
      return (await text(page, '#slot-note')).length > 30;
    },
    'vet/services': async () => (await page.locator('[lang=la]').count()) === 3,
    'tools/tool': async () => { await page.goto(`${page.url()}?id=bow-saw`); return /0[.,]00/.test(await text(page, '.two')); },
    'tools/catalogue': async () => {
      const n = await page.locator('#list h2').allTextContents();
      return n.length === 6 && [...n].sort().join() !== n.join();
    },
    'recipes/recipe': async () => page.locator('.scroll').evaluate((e) => e.scrollWidth > e.clientWidth && document.documentElement.scrollWidth <= window.innerWidth),
    'trains/timetable': async () => {
      await expect(page.locator('#wait'), 'decoy').not.toBeEmpty();
      await page.locator('#result table').waitFor();
      const dash = await page.locator('td [role=img]').count();
      await page.locator('[value=sat]').check();
      await page.locator('#result caption').filter({ hasText: /^6/ }).waitFor();
      return dash === 2 && /^00:/.test(await text(page, 'tbody tr:last-child td:last-child'));
    },
    'school/courses': async () => {
      const wait = page.locator('#list a[href$="repair"]');
      need(/waiting|attente/i.test((await wait.textContent()) ?? ''));
      await page.locator('#list button').nth(2).click();
      return (await page.locator('#info-t').getAttribute('lang')) === 'es';
    },
  };
  await page.setViewportSize({ width: 390, height: 800 });
  for (const at of new Set(key.decoys.map((d) => `${d.site}/${d.page}`))) {
    const [site = '', name = ''] = at.split('/');
    for (const revision of Object.values(key.revisions[site] ?? {})) {
      for (const locale of QA_LOCALES) {
        await page.goto(`${server.origin}/${site}/${revision}/${locale}/${name}`);
        const check = found[at];
        expect(check ? await check().catch(() => false) : false, 'decoy').toBe(true);
      }
    }
  }
});
