import { describe, expect, it } from 'vitest';
import { matchesRoute, mayAct, readAddress, repeats } from '../../src/qa/discovery/address';
import { MapStore } from '../../src/qa/discovery/MapStore';
import { coverageView } from '../../src/qa/discovery/map';
import type { PageFacts } from '../../src/qa/discovery/pageLinks';
import { readSitemap, sitemapAddresses } from '../../src/qa/discovery/sitemap';
import { newWalk, PAUSE_MS, rerun, walkSite, type Probe, type SiteWalk, type WalkSettings } from '../../src/qa/discovery/walk';
import { AgentError } from '../../src/shared/types/results';
import { memoryArea } from '../capabilityFixtures';

const S = 'https://shop.example.test';
const id = (path: string) => readAddress(S + path)!.id;

describe('addresses', () => {
  it('drops tracking, session names and places on the page', () => {
    expect(id('/a?utm_source=x&gclid=1&PHPSESSID=2#top')).toBe(`${S}/a`);
    expect(id('/a?b=1&a=2')).toBe(id('/a?a=2&b=1'));
  });
  it.each([['/list?page=1', '/list?page=2'], ['/a?lang=en', '/a?lang=fr'], ['/a?id=1', '/a?id=2'], ['/en/a', '/fr/a'], ['/app#/one', '/app#/two'], ['/a?ref=main', '/a?ref=other'], ['/a?t=1&t=2', '/a?t=2&t=1'], ['/a', '/a/'], ['/a', '/A']])('keeps %s and %s apart', (a, b) => {
    expect(id(a)).not.toBe(id(b));
  });
  it('leaves an address without tracking as the site wrote it', () => {
    expect(readAddress(`${S}/a?q=x%20y&flag`)!.url).toBe(`${S}/a?q=x%20y&flag`);
  });
  it.each([['/product/12', '/product/:id'], ['/fr/product/12', '/:locale/product/:id'], ['/pt-BR/', '/:locale'], ['/list?sort=a&page=2', '/list?page&sort'], ['/a?lang=fr', '/a'], ['/app#/user/5', '/app#/user/:id'], ['/io/status', '/io/status']])('gives %s the route %s', (path, template) => {
    expect(readAddress(S + path)!.template).toBe(template);
  });
  it('reads the language from the address', () => {
    expect([readAddress(`${S}/fr/a`)!.locale, readAddress(`${S}/a?lang=de-at`)!.locale, readAddress(`${S}/xx/a`)!.locale]).toEqual(['fr', 'de-AT', undefined]);
  });
  it('is nothing for other kinds of link', () => {
    expect(['mailto:a@example.test', 'javascript:void 0', 'http://'].map((u) => readAddress(u))).toEqual([undefined, undefined, undefined]);
  });
  it.each(['/cart/add?item=4', '/add-to-cart/4', '/shop?add-to-cart=4', '/wishlist_remove', '/post/3/vote', '/x?action=publish', '/app#/cart/clear', '/verify?t=1'])('takes %s for an action', (p) => {
    expect(mayAct(S + p)).toBe(true);
  });
  it.each(['/cart', '/address', '/products/new', '/pay-monthly-plans', '/blog/how-to-cancel', '/x?action=view', '/checkout'])('takes %s for a page', (p) => {
    expect(mayAct(S + p)).toBe(false);
  });
  it('also reads the words of the link', () => {
    expect(['Log out', 'Delete this', 'Supprimer', 'Buy now'].map((t) => mayAct(`${S}/x`, t))).toEqual([true, true, true, true]);
    expect(['Logbook', 'Deleted scenes', 'Buying guide'].map((t) => mayAct(`${S}/x`, t))).toEqual([false, false, false]);
  });
  it('sees a path that goes round', () => {
    expect([repeats(`${S}/a/b/a/b/a/b`), repeats(`${S}/x/more/more/more/`), repeats(`${S}/a/a/b`)]).toEqual([true, true, false]);
  });
  it('matches routes as the owner writes them', () => {
    const a = readAddress(`${S}/product/12?tab=2`)!;
    expect(['/product/*', '/product/12', '/product/:id?tab', `${S}/product/12?tab=2`, '/product/12?tab=2'].every((p) => matchesRoute(a, p))).toBe(true);
    expect(['/product', '/product/1', '/other/*', 'https://other.example.test/product/12?tab=2'].some((p) => matchesRoute(a, p))).toBe(false);
  });
});

describe('sitemap', () => {
  it('reads addresses, an index and escaped characters', () => {
    expect(readSitemap(`<urlset><!-- <loc>${S}/no</loc> --><url><loc> ${S}/a?x=1&amp;y=2 </loc></url><url><loc><![CDATA[${S}/b]]></loc></url></urlset>`)).toEqual({ index: false, urls: [`${S}/a?x=1&y=2`, `${S}/b`] });
  });
  it('asks only the site itself and ends with an index that names itself', async () => {
    const asked: string[] = [];
    const files: Record<string, string> = {
      [`${S}/robots.txt`]: `Sitemap: https://other.example.test/s.xml\nsitemap: ${S}/index.xml`,
      [`${S}/index.xml`]: `<sitemapindex><sitemap><loc>${S}/index.xml</loc></sitemap><sitemap><loc>${S}/1.xml</loc></sitemap><sitemap><loc>https://other.example.test/2.xml</loc></sitemap></sitemapindex>`,
      [`${S}/1.xml`]: `<urlset><url><loc>${S}/a</loc></url><url><loc>https://other.example.test/b</loc></url></urlset>`,
    };
    expect(await sitemapAddresses(S, async (u) => (asked.push(u), files[u]))).toEqual([`${S}/a`]);
    expect(asked).toEqual([`${S}/robots.txt`, `${S}/index.xml`, `${S}/1.xml`]);
  });
});

interface FakePage { links?: (string | [string, string])[]; to?: string; status?: number; statuses?: number[]; layout?: string; signIn?: boolean; error?: AgentError; probe?: Probe }
const settings = (over: Partial<WalkSettings> = {}): WalkSettings => ({ maxPages: 50, maxDepth: 4, perKind: 3, critical: [], changed: [], ...over });

/** A site as a list of pages; the walk sees it only through its ports. */
function fake(pages: Record<string, FakePage>, over: { sitemap?: string[]; saveFails?: number; at?: string } = {}) {
  const opened: string[] = [];
  const times: number[] = [];
  const saved: SiteWalk[] = [];
  let now = 1_000;
  let at = over.at ?? '';
  const get = (url: string) => pages[url.replace(S, '')] ?? { status: 404 };
  const ports = {
    judge: async (url: string) => (!url.startsWith(S) ? { ok: false as const, code: 'OUT_OF_SCOPE', reason: 'Another site.' } : url.includes('/admin') ? { ok: false as const, code: 'EXCLUDED_PATH', reason: 'The page is under /admin.' } : { ok: true as const }),
    probe: async (url: string): Promise<Probe> => (!at.startsWith(S) ? { kind: 'unavailable' } : (get(url).probe ?? { kind: 'arrives', url: get(url).to ? S + get(url).to : url })),
    open: async (url: string) => {
      opened.push(url.replace(S, ''));
      times.push(now);
      now += 100;
      const p = get(url);
      if (p.error) throw p.error;
      at = p.to ? S + p.to : url;
      const status = p.statuses?.shift() ?? p.status ?? 200;
      return { status };
    },
    read: async (): Promise<PageFacts> => {
      const p = get(at);
      return { url: at, lang: 'en', viewport: { width: 800, height: 600 }, states: [], hidden: 0, layout: p.layout ?? 'plain', signIn: p.signIn ?? false, links: (p.links ?? []).map((l) => { const [href, text] = typeof l === 'string' ? [l, l] : l; return { href: new URL(href, at).href, text }; }) };
    },
    sitemap: async () => (over.sitemap ?? []).map((p) => S + p),
    save: async (w: SiteWalk) => {
      saved.push(structuredClone(w));
      if (saved.length === over.saveFails) throw new Error('the worker is gone');
    },
    now: () => now,
    sleep: async (ms: number) => void (now += ms),
  };
  const walk = (s: Partial<WalkSettings> = {}, from: SiteWalk = newWalk(), signal = new AbortController().signal) => walkSite(from, [`${S}/`], settings(s), ports, signal);
  const page = (w: SiteWalk, path: string) => w.pages[id(path)];
  return { walk, opened, times, saved, page };
}
const many = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i + 1));

describe('the walk', () => {
  it('records where a page is linked from, once per page', async () => {
    const f = fake({ '/': { links: [['/a', 'First'], ['/a?utm_medium=x', 'Again']] }, '/a': { links: [['/', 'Home']] } });
    const w = await f.walk();
    expect(f.opened).toEqual(['/', '/a']);
    expect(f.page(w, '/a')).toMatchObject({ status: 'covered', depth: 1, from: [{ page: `${S}/`, text: 'First' }] });
  });
  it('never opens another site, an excluded page, a file or an action, and says why', async () => {
    const f = fake({ '/': { links: ['https://other.example.test/x', 'https://other.example.test/y', '/admin/x', '/a.pdf', '/cart/add?i=1', ['/x', 'Delete account']] } });
    const w = await f.walk();
    expect(f.opened).toEqual(['/']);
    expect(w.external).toEqual({ 'https://other.example.test': 1 });
    expect(Object.values(w.pages).filter((p) => p.status === 'excluded').map((p) => p.reason)).toEqual(['The page is under /admin.', 'A file, not a page.', 'Opening it may change something on the site.', 'Opening it may change something on the site.']);
  });
  it('does not keep an address that carries a secret', async () => {
    const f = fake({ '/': { links: [`/r?access_token=${'a1B2'.repeat(10)}`] } });
    const w = await f.walk();
    expect(JSON.stringify(w)).not.toContain('a1B2');
    expect(w.notKept).toBe(1);
  });
  it('ends a calendar, a filter and a list of alike pages, and opens a page that looks different', async () => {
    const pages: Record<string, FakePage> = { '/': { links: ['/cal?m=1', '/find?a=1', ...many(30, (i) => `/town/place-${'abcdefghijklmnopqrstuvwxyzäöüß'[i - 1]}`)] } };
    for (let i = 1; i < 60; i++) pages[`/cal?m=${i}`] = { links: [`/cal?m=${i + 1}`] };
    const f = fake(new Proxy(pages, { get: (t, k: string) => t[k] ?? (k.startsWith('/find') ? { links: ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => `${k}&${x}=1`) } : { layout: 'plain' }) }));
    await f.walk({ maxPages: 100, maxDepth: 10 });
    const n = (s: string) => f.opened.filter((o) => o.startsWith(s)).length;
    expect([n('/cal'), n('/town')]).toEqual([3, 3]);
    expect(n('/find')).toBeLessThanOrEqual(9);
  });
  it('opens each language and critical pages of a full route', async () => {
    const f = fake({ '/': { links: [...many(9, (i) => `/product/${i}`), ...many(9, (i) => `/fr/product/${i}`)] }, ...Object.fromEntries([...many(9, (i) => `/product/${i}`), ...many(9, (i) => `/fr/product/${i}`)].map((p) => [p, {}])) });
    const w = await f.walk({ perKind: 1, critical: ['/product/8'] });
    expect(f.opened[0]).toBe('/product/8');
    expect(f.opened.filter((o) => o.startsWith('/fr/'))).toHaveLength(1);
    expect(coverageView({ role: '', walk: w }, settings({ perKind: 1 })).rows.find((r) => r.route === '/:locale/product/:id')!.counts).toMatchObject({ covered: 1, sampled: 8 });
  });
  it('waits between pages, a page that failed included', async () => {
    const f = fake({ '/': { links: ['/a', '/b'] }, '/a': {} });
    await f.walk();
    expect(f.times.slice(1).every((t, i) => t - f.times[i]! >= PAUSE_MS)).toBe(true);
  });
  it('keeps to depth and pages, and says what was left', async () => {
    const f = fake({ '/': { links: ['/a'] }, '/a': { links: ['/b/x'] }, '/b/x': { links: ['/c/x/y'] } });
    const deep = await f.walk({ maxDepth: 1 });
    expect(f.opened).toEqual(['/', '/a']);
    expect(coverageView({ role: '', walk: deep }, settings({ maxDepth: 1 })).rows.find((r) => r.route === '/b/x')!.reasons).toEqual([{ status: 'untested', reason: 'More than 1 links away from the start pages.', pages: 1 }]);
    const g = fake({ '/': { links: ['/a', '/b'] }, '/a': {}, '/b': {} });
    const few = await g.walk({ maxPages: 2 });
    expect(g.opened).toHaveLength(2);
    expect(coverageView({ role: '', walk: few }, settings({ maxPages: 2 }))).toMatchObject({ stopped: 'The limit of 2 pages was reached.', totals: { covered: 2, untested: 1 } });
  });
  it('writes down redirects without opening what they refuse', async () => {
    const f = fake({ '/': { links: ['/old', '/loop', '/secret-door', '/me'] }, '/old': { to: '/new' }, '/new': {}, '/loop': { probe: { kind: 'redirect' } }, '/secret-door': { to: '/admin/x' }, '/me': { to: '/enter' }, '/enter': { signIn: true } });
    const w = await f.walk();
    expect(f.opened).toEqual(['/', '/new', '/enter']);
    expect(f.page(w, '/old')).toMatchObject({ status: 'covered', redirectsTo: `${S}/new` });
    expect(f.page(w, '/loop')).toMatchObject({ status: 'inaccessible', failure: 'redirect' });
    expect(f.page(w, '/secret-door')).toMatchObject({ status: 'excluded', reason: expect.stringContaining('/admin') as string });
    expect(f.page(w, '/me')).toMatchObject({ status: 'inaccessible', failure: 'sign-in' });
  });
  it('tries a server error once more, a missing page not', async () => {
    const f = fake({ '/': { links: ['/a', '/b', '/gone'] }, '/a': { statuses: [502, 200] }, '/b': { status: 500 } });
    const w = await f.walk();
    expect(f.opened).toEqual(['/', '/a', '/a', '/b', '/b', '/gone']);
    expect([f.page(w, '/a')!.status, f.page(w, '/b')!.reason, f.page(w, '/gone')!.reason]).toEqual(['covered', 'The server answered with status 500.', 'The server answered with status 404.']);
  });
  it('stops when the site asks for less', async () => {
    const f = fake({ '/': { links: ['/a', '/b'] }, '/a': { status: 429 }, '/b': {} });
    const w = await f.walk();
    expect(f.opened).toEqual(['/', '/a']);
    expect(w.stopped).toContain('429');
  });
  it('marks a page that leads out and goes on; a full counter ends it; a closed tab is an error', async () => {
    const refusal = (scopeCode: string, code: 'POLICY_BLOCKED' | 'BUDGET_EXCEEDED' = 'POLICY_BLOCKED') => new AgentError(code, scopeCode, false, { scopeCode });
    const f = fake({ '/': { links: ['/a', '/b', '/c', '/d'] }, '/a': { error: refusal('REDIRECT_OUT_OF_SCOPE') }, '/b': {}, '/c': { error: refusal('LIMIT_REACHED', 'BUDGET_EXCEEDED') } });
    const w = await f.walk();
    expect([f.page(w, '/a')!.failure, f.page(w, '/b')!.status, f.page(w, '/d')!.status, w.stopped]).toEqual(['left-scope', 'covered', undefined, 'LIMIT_REACHED']);
    const g = fake({ '/': { error: new AgentError('TAB_NOT_FOUND', 'gone') } });
    await expect(g.walk()).rejects.toThrow('gone');
  });
  it('goes on after an interruption without opening a finished page again', async () => {
    const pages = { '/': { links: ['/a', '/b'] }, '/a': {}, '/b': {} };
    const f = fake(pages, { saveFails: 3 });
    await expect(f.walk()).rejects.toThrow('the worker is gone');
    // The tab still shows the last page.
    const g = fake(pages, { at: `${S}/a` });
    const w = await g.walk({}, f.saved[2]);
    expect([f.opened, g.opened]).toEqual([['/', '/a'], ['/b']]);
    expect(w.opened).toBe(3);
  });
  it('opens nothing after it was stopped', async () => {
    const f = fake({ '/': {} });
    await expect(f.walk({}, newWalk(), AbortSignal.abort())).rejects.toThrow('stopped');
    expect(f.opened).toEqual([]);
  });
  it('reruns the changed routes and what is new on them', async () => {
    const pages: Record<string, FakePage> = { '/': { links: ['/a', '/b'] }, '/a': {}, '/b': {} };
    const first = await fake(pages).walk();
    const g = fake({ ...pages, '/a': { status: 404 }, '/b': { links: ['/n'] }, '/n': {} });
    const w = await g.walk({ changed: ['/a', '/b', '/zzz/*'] }, rerun(first, ['/a', '/b', '/zzz/*']));
    expect(g.opened).toEqual(['/a', '/b', '/n']);
    expect([g.page(w, '/')!.status, g.page(w, '/a')!.status, g.page(w, '/n')!.status]).toEqual(['covered', 'inaccessible', 'covered']);
    expect(coverageView({ role: '', walk: w }, settings({ changed: ['/a', '/zzz/*'] })).unknownChanged).toEqual(['/zzz/*']);
  });
  it('takes pages only the sitemap names', async () => {
    const f = fake({ '/': {}, '/only': {} }, { sitemap: ['/only', '/logout-x', '/y.pdf'] });
    await f.walk();
    expect(f.opened).toContain('/only');
    expect(f.opened).not.toContain('/y.pdf');
  });
});

describe('the map', () => {
  it('counts each page once and shows what another role reached', async () => {
    const guest = await fake({ '/': { links: ['/me'] }, '/me': { to: '/enter' }, '/enter': { signIn: true } }).walk();
    const editor = await fake({ '/': { links: ['/me'] }, '/me': {} }).walk();
    const v = coverageView({ role: '', walk: guest }, settings(), [{ role: 'editor', walk: editor }]);
    expect(v.rows.filter((r) => r.route === '/me').map((r) => [r.role, r.counts.covered, r.counts.inaccessible])).toEqual([['', 0, 1], ['editor', 1, 0]]);
    expect(Object.values(v.totals).reduce((a, b) => a + b, 0)).toBe(Object.keys(guest.pages).length);
  });
});

describe('MapStore', () => {
  const area = () => {
    const m = memoryArea();
    return { ...m, remove: async (k: string) => void m.data.delete(k) };
  };
  const done = (): SiteWalk => ({ ...newWalk(), done: true });
  it('keeps the last two maps of a site and role and removes the rest', async () => {
    const a = area();
    const s = new MapStore(a);
    const owner = { projectId: 'p', environmentId: 'e' };
    for (let i = 1; i <= 4; i++) await s.save(`run${i}`, owner, done(), i);
    await s.save('role', { ...owner, roleId: 'editor' }, done(), 5);
    expect([...a.data.keys()].sort()).toEqual(['siteMap:role', 'siteMap:run3', 'siteMap:run4', 'siteMaps']);
    expect((await s.latest(owner, 'run4')).map((m) => m.roleId)).toEqual(['editor', undefined]);
    expect(await s.latest({ projectId: 'q', environmentId: 'e' }, '')).toEqual([]);
    await s.forget('role');
    expect(await s.load('role')).toBeUndefined();
  });
  it('does not start a rerun from a map that was not finished', async () => {
    const s = new MapStore(area());
    await s.save('open', { projectId: 'p', environmentId: 'e' }, newWalk(), 1);
    expect(await s.latest({ projectId: 'p', environmentId: 'e' }, '')).toEqual([]);
  });
});
