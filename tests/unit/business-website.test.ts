/** Company website inspection (#367): addresses, page choice, extraction on hand-written pages, and the bounded run. */
import { describe, expect, it, vi } from 'vitest';
import { checkAddress, looksLike, type ApprovedCompany } from '../../src/business/website/address';
import { capturePage, type PageCapture } from '../../src/business/website/capture';
import { countriesIn, extractFacts, normAddress, normPhone, parseAmount } from '../../src/business/website/extract';
import { inspectCompanyWebsite, type InspectPorts, type OpenResult } from '../../src/business/website/inspect';
import { kindOf, planPages, type PageKind } from '../../src/business/website/pages';

const acme: ApprovedCompany = { id: 'acme', name: 'Quillstone', country: 'GB', domains: ['quillstone.example.com'], subsidiaries: [{ name: 'Quillstone Labs', domain: 'labs.quillstone.example.com' }] };

describe('checkAddress', () => {
  const reason = (u: string, others: ApprovedCompany[] = []) => {
    const c = checkAddress(u, acme, others);
    return c.ok ? 'ok' : c.reason;
  };
  it('accepts approved domains and their subdomains, and names a subsidiary', () => {
    expect(checkAddress('https://www.quillstone.example.com/about#team', acme)).toEqual({ ok: true, url: 'https://www.quillstone.example.com/about' });
    expect(checkAddress('https://labs.quillstone.example.com/', acme)).toMatchObject({ ok: true, subsidiary: 'Quillstone Labs' });
  });
  it.each([
    ['javascript:alert(1)', 'invalid'],
    ['https://user:pw@quillstone.example.com/', 'invalid'],
    ['http://localhost/', 'private_network'],
    ['http://127.0.0.1/', 'private_network'],
    ['http://192.168.1.4/', 'private_network'],
    ['http://2130706433/', 'private_network'],
    ['http://[::1]/', 'private_network'],
    ['http://intranet/', 'private_network'],
    ['http://wiki.corp/', 'private_network'],
    ['https://quillstone.example.com:8443/', 'outside_domains'],
    ['https://news.example.net/quillstone', 'outside_domains'],
    ['https://quillstone.example.com/login', 'login'],
    ['https://accounts.quillstone.example.com/', 'login'],
    ['https://quillstone.example.com/files/report.pdf', 'download'],
  ])('%s → %s', (u, want) => expect(reason(u)).toBe(want));
  it('refuses a domain approved for two companies', () => {
    expect(reason('https://quillstone.example.com/', [{ id: 'other', name: 'Other', domains: ['quillstone.example.com'] }])).toBe('ambiguous_domain');
  });
});

describe('looksLike', () => {
  it.each(['nordlicht.net', 'nordlicht-group.com', 'n0rdlicht.com', 'nordllcht.com', 'nordlihct.com', 'nordlicht.com.evil.io', 'xn--nrdlicht-n4a.com', 'login-nordlicht.co.uk'])('%s imitates nordlicht.com', (h) => expect(looksLike(h, 'nordlicht.com')).toBe(true));
  it.each(['www.nordlicht.com', 'shop.nordlicht.com', 'sunlight.com', 'example.org'])('%s does not', (h) => expect(looksLike(h, 'nordlicht.com')).toBe(false));
});

describe('page choice', () => {
  const link = (text: string, path: string) => ({ text, href: `https://quillstone.example.com${path}` });
  it.each<[string, string, PageKind | undefined]>([
    ['Über uns', '/x', 'about'],
    ['À propos', '/x', 'about'],
    ['Quiénes somos', '/x', 'about'],
    ['Mentions légales', '/x', 'legal'],
    ['Impressum', '/x', 'legal'],
    ['Lösungen', '/x', 'products'],
    ['', '/kontakt.html', 'contact'],
    ['Privacy notice', '/legal/privacy', undefined],
    ['Contact support', '/support/contact', undefined],
    ['Read how our products helped a customer grow', '/stories/1', undefined],
  ])('%s %s → %s', (t, p, want) => expect(kindOf(link(t, p))).toBe(want));
  it('takes one page per kind, the entity first, on approved addresses only', () => {
    const links = [link('Products', '/shop/all/products'), link('Products', '/products'), link('Contact', '/contact'), link('Legal notice', '/legal'), { text: 'About', href: 'https://quillstone.example.net/about' }];
    expect(planPages({ links } as PageCapture, acme).map((p) => [p.kind, new URL(p.url).pathname])).toEqual([['legal', '/legal'], ['contact', '/contact'], ['products', '/products']]);
  });
});

function read(page: PageKind, html: string) {
  document.body.innerHTML = html;
  const { facts, withheld } = extractFacts(capturePage(document), { page, domains: ['example.com'], observedAt: '2026-12-23T00:00:00.000Z' });
  const get = (field: string) => facts.filter((f) => f.field === field).map((f) => f.value);
  return { facts, withheld, get };
}

describe('extractFacts on hand-written pages', () => {
  it('UK: a trading name, one long sentence, and a company it is not', () => {
    const r = read('legal', `<p>Fernhollow is a trading name of Fernhollow Trading Limited, a company registered in England and Wales (company number 01234567). Registered office: 4th Floor, 12 Sample Road, Testford, EX1 2AB. VAT no. GB 123 4567 89.</p><p>We are not affiliated with Fern Hollow Group PLC.</p>`);
    expect(r.get('registered_name')).toEqual(['Fernhollow Trading Limited']);
    expect(r.facts.find((f) => f.field === 'registration_number')).toMatchObject({ value: '01234567', country: 'GB' });
    expect(r.get('address')).toEqual(['4th Floor, 12 Sample Road, Testford, EX1 2AB']);
    expect(r.get('vat_number')).toEqual(['GB 123 4567 89']);
  });
  it('Germany: labels on the line above, and people in charge left out', () => {
    const r = read('legal', `<p>Muster &amp; Söhne GmbH &amp; Co. KG</p><p>Musterweg 12a</p><p>D-20095 Hamburg</p><p>Vertreten durch die Muster Verwaltungs GmbH, diese vertreten durch Erika Muster</p><p>Registernummer: HRA 12345</p><p>Umsatzsteuer-Identifikationsnummer:<br>DE 123 456 789</p><p>Tel.: 040 / 123 45 67<br>Fax: 040 / 123 45 68</p><p>Verantwortlich für den Inhalt: Max Muster, Musterweg 12a, 20095 Hamburg</p>`);
    expect(r.get('registered_name')).toEqual(['Muster & Söhne GmbH & Co. KG']);
    expect(r.get('address')).toEqual(['Musterweg 12a, D-20095 Hamburg']);
    expect(r.get('vat_number')).toEqual(['DE 123 456 789']);
    expect(r.get('phone')).toEqual(['040 / 123 45 67']);
    expect(JSON.stringify(r.facts)).not.toMatch(/Max|Erika/);
  });
  it('France: the publisher, not the host', () => {
    const r = read('legal', `<p>Le site est édité par la société Papaver, SAS au capital de 10 000 euros, immatriculée au RCS de Lyon sous le numéro 123 456 789, dont le siège social est situé 5 rue des Tests, 69001 Lyon.</p><h2>Hébergement</h2><p>OVX SAS, 2 rue Serveur, 59100 Roubaix</p>`);
    expect(r.get('registered_name')).toEqual(['Papaver, SAS']);
    expect(r.get('address')).toEqual(['5 rue des Tests, 69001 Lyon']);
    expect(r.facts.find((f) => f.field === 'registration_number')).toMatchObject({ normalized: '123456789', authority: 'RCS' });
  });
  it('Italy: everything on one line, the fax left out', () => {
    const r = read('contact', `<p>Rivalto S.p.A. - Via della Prova, 7 - 20121 Milano (MI) - P.IVA 01234567890 - Tel. 02 1234567 - Fax 02 7654321</p>`);
    expect(r.get('registered_name')).toEqual(['Rivalto S.p.A.']);
    expect(r.get('address')).toEqual(['Via della Prova, 7, 20121 Milano (MI)']);
    expect(r.get('phone')).toEqual(['02 1234567']);
  });
  it('a definition list, Austria and Spain', () => {
    expect(read('legal', `<dl><dt>Company name</dt><dd>Aldergate Systems Ltd</dd><dt>Company number</dt><dd>SC123456</dd></dl>`).get('registration_number')).toEqual(['SC123456']);
    const at = read('legal', `<p>Osterfeld KG, Am Ring 4, 1010 Wien, Österreich</p><p>FN 123456 a, Handelsgericht Wien</p><p>UID-Nr.: ATU12345678</p>`);
    expect([at.get('registered_name'), at.get('address'), at.get('vat_number')]).toEqual([['Osterfeld KG'], ['Am Ring 4, 1010 Wien, Österreich'], ['ATU12345678']]);
    expect(read('legal', `<p>Denominación social: Arcolino Ibérica SL</p><p>Dirección: Avenida de la Prueba, 10, 08001 Barcelona, España</p>`).get('address')).toEqual(['Avenida de la Prueba, 10, 08001 Barcelona, España']);
  });
  it('prices keep their unit, their item and "from", and a saving is not a price', () => {
    const r = read('pricing', `<h3>Starter</h3><p>From $9 per user per month, billed annually</p><h3>Team</h3><p>$1,299/yr</p><p>Save 20% or $200 a year</p><table><tr><td>Basic</td><td>€10/month</td></tr></table><h3>Pro</h3><p>49 CHF</p>`);
    expect(r.facts.map((f) => f.price)).toEqual([
      { amount: 9, currency: '$', unit: 'user/month', item: 'Starter', from: true },
      { amount: 1299, currency: '$', unit: 'year', item: 'Team' },
      { amount: 10, currency: 'EUR', unit: 'month', item: 'Basic' },
      { amount: 49, currency: 'CHF', item: 'Pro' },
    ]);
  });
  it('customers are not offerings, an acquired company is not the operator, and an ambiguous or denied country is no market', () => {
    expect(read('products', `<h1>Our products</h1><h2>Cloud Backup</h2><h3>Why choose us?</h3><h2>What our customers say</h2><h3>Beta AG</h3><h2>Mail Archive</h2>`).get('offering')).toEqual(['Cloud Backup', 'Mail Archive']);
    const r = read('about', `<p>We acquired Beta Widgets Ltd in 2020 and serve customers in Germany and Georgia.</p><p>Available in Canada. Not available in China.</p>`);
    expect(r.get('registered_name')).toEqual([]);
    expect(r.get('market')).toEqual(['DE', 'CA']);
  });
  it('contact channels: role mailboxes on approved domains and labelled lines only', () => {
    const r = read('contact', `<p>info@example.com, jane.doe@example.com, info@other.example.net</p><p>Jane Doe +44 20 7946 0001</p><p>Mobile: +44 7700 900123</p><a href="tel:+447700900456">Jane</a>`);
    expect(r.get('email')).toEqual(['info@example.com']);
    expect(r.get('phone')).toEqual([]);
    expect(r.withheld).toEqual({ personalEmail: 1, foreignEmail: 1, mobilePhone: 2 });
    expect(JSON.stringify(r.facts)).not.toMatch(/jane|7700/i);
  });
  it('markup about another organisation, a person, or broken markup states nothing', () => {
    const ld = (o: unknown) => `<script type="application/ld+json">${typeof o === 'string' ? o : JSON.stringify(o)}</script>`;
    const r = read('home', ld({ '@type': 'Organization', url: 'https://other.example.net', legalName: 'Other Ltd' }) + ld({ '@type': 'Person', name: 'Jane Doe', telephone: '+44 20 7946 0002' }) + ld('{broken'));
    expect(r.facts).toEqual([]);
    expect(read('home', ld({ '@graph': [{ '@type': 'Corporation', url: 'https://www.example.com/', legalName: 'Tessera Ltd', areaServed: ['GB', 'France'] }] })).facts.map((f) => [f.field, f.value, 'path' in f.locator && f.locator.path])).toEqual([
      ['registered_name', 'Tessera Ltd', 'jsonld[0].@graph[0].legalName'],
      ['market', 'GB', 'jsonld[0].@graph[0].areaServed'],
      ['market', 'FR', 'jsonld[0].@graph[0].areaServed'],
    ]);
  });
  it('helpers', () => {
    expect(['1.299,00', '1,299.00', "1'299", '1 299,5', '29'].map(parseAmount)).toEqual([1299, 1299, 1299, 1299.5, 29]);
    expect([normPhone('+49 (0)30 123456'), normPhone('0049 30 123456'), normPhone('030 / 123456'), normPhone('12345')]).toEqual(['+4930123456', '+4930123456', '030123456', undefined]);
    expect(normAddress('Teststr. 5, D-10115 Berlin, Deutschland')).toBe(normAddress('Teststraße 5, 10115 Berlin'));
    expect(countriesIn('Österreich, Schweiz et Royaume-Uni')).toEqual(['AT', 'CH', 'GB']);
  });
});

describe('inspectCompanyWebsite', () => {
  const HOST = 'https://quillstone.example.com';
  const page = (path: string, over: Partial<PageCapture> = {}): PageCapture => ({ url: HOST + path, title: '', lines: [], links: [], jsonLd: [], truncated: false, ...over });
  const home = page('/', { lines: [{ text: '© 2026 Quillstone Ltd' }], links: ['legal', 'contact', 'about', 'pricing', 'products'].map((p) => ({ text: p, href: `${HOST}/${p}` })) });
  const site = (over: Record<string, OpenResult> = {}, clock = { t: 0 }) => {
    const open = vi.fn(async (url: string): Promise<OpenResult> => over[new URL(url).pathname] ?? { status: 'ok', url, capture: new URL(url).pathname === '/' ? home : page(new URL(url).pathname) });
    const ports: InspectPorts = { open, now: () => clock.t, sleep: vi.fn(async () => undefined) };
    return { open, ports, clock };
  };
  const base = { company: acme, policy: { allowed: true } };

  it('opens nothing without the owner\'s permission for the source, or on an unapproved start', async () => {
    const s = site();
    expect((await inspectCompanyWebsite({ ...base, policy: { allowed: false }, ports: s.ports })).stopped).toBe('not_allowed');
    expect((await inspectCompanyWebsite({ ...base, startUrl: 'https://quillstone.example.net/', ports: s.ports })).stopped).toBe('start_refused');
    expect(s.open).not.toHaveBeenCalled();
  });
  it('stops at the page budget and lists what it did not open', async () => {
    const s = site();
    const r = await inspectCompanyWebsite({ ...base, budget: { maxPages: 3 }, policy: { allowed: true, minDelayMs: 500 }, ports: s.ports });
    expect(r).toMatchObject({ stopped: 'page_budget', requests: 3 });
    expect(r.notOpened.map((p) => p.kind)).toEqual(['about', 'pricing', 'products']);
    expect(s.ports.sleep).toHaveBeenCalledTimes(2);
  });
  it.each(['denied', 'challenge', 'login'] as const)('%s ends the run without a retry', async (status) => {
    const s = site({ '/legal': { status } });
    const r = await inspectCompanyWebsite({ ...base, ports: s.ports });
    expect(r).toMatchObject({ stopped: status, requests: 2 });
  });
  it('a missing page or an open that throws does not end the run', async () => {
    const s = site({ '/legal': { status: 'not_found' } });
    s.open.mockImplementationOnce(async (url) => ({ status: 'ok', url, capture: home })).mockImplementationOnce(async () => { throw new Error('net'); });
    const r = await inspectCompanyWebsite({ ...base, ports: s.ports });
    expect(r.stopped).toBe('done');
    expect(r.pages.map((p) => p.status)).toEqual(['read', 'unavailable', 'read', 'read', 'read', 'read']);
  });
  it('skips disallowed paths', async () => {
    const s = site();
    const r = await inspectCompanyWebsite({ ...base, policy: { allowed: true, disallowedPaths: ['/pricing'] }, ports: s.ports });
    expect(r.pages.find((p) => p.kind === 'pricing')?.status).toBe('disallowed');
    expect(s.open.mock.calls.flat()).not.toContain(`${HOST}/pricing`);
  });
  it('a page that hangs ends with the time budget, and cancelling ends it at once', async () => {
    const s = site();
    s.open.mockImplementation(() => new Promise(() => undefined));
    expect((await inspectCompanyWebsite({ ...base, budget: { maxMs: 20 }, ports: s.ports })).stopped).toBe('time_budget');
    const c = new AbortController();
    const p = inspectCompanyWebsite({ ...base, ports: s.ports, signal: c.signal });
    c.abort();
    expect((await p).stopped).toBe('cancelled');
  });
  it('reuses fresh pages without a request, and reports what changed once they are stale', async () => {
    const s = site();
    const first = await inspectCompanyWebsite({ ...base, ports: s.ports });
    expect(first.requests).toBe(6);
    s.clock.t = 1_000;
    const second = await inspectCompanyWebsite({ ...base, previous: first.records, ports: s.ports });
    expect(second.requests).toBe(0);
    expect(second.fields).toEqual(first.fields);
    s.clock.t = 8 * 86_400_000;
    s.open.mockImplementation(async (url) => ({ status: 'ok', url, capture: url.endsWith('/legal') ? page('/legal', { lines: [{ text: 'new' }] }) : new URL(url).pathname === '/' ? home : page(new URL(url).pathname) }));
    const third = await inspectCompanyWebsite({ ...base, previous: first.records, ports: s.ports });
    expect(third.pages.filter((p) => p.status === 'read' && p.changed).map((p) => p.kind)).toEqual(['legal']);
  });
  it('a record of a domain that is no longer approved is not reused', async () => {
    const s = site();
    const first = await inspectCompanyWebsite({ ...base, ports: s.ports });
    const moved = first.records.map((r) => ({ ...r, url: r.url.replace('.example.com', '.example.net') }));
    expect((await inspectCompanyWebsite({ ...base, previous: moved, ports: s.ports })).requests).toBe(6);
  });
  it('a redirect or canonical link off the approved domains needs a review; an approved subsidiary keeps its name', async () => {
    const off = site({ '/': { status: 'ok', url: 'https://elsewhere.example.net/', capture: home } });
    expect(await inspectCompanyWebsite({ ...base, ports: off.ports })).toMatchObject({ requests: 1, records: [], identity: { status: 'needs_review' } });
    const canon = site({ '/': { status: 'ok', url: `${HOST}/`, capture: { ...home, links: [], canonical: 'https://quillstone.example.net/' } } });
    expect((await inspectCompanyWebsite({ ...base, ports: canon.ports })).identity.reasons).toEqual(['canonical_unapproved']);
    const sub = site({ '/about': { status: 'ok', url: 'https://labs.quillstone.example.com/', capture: page('/', { lines: [{ text: '© Quillstone Labs GmbH' }] }) } });
    const r = await inspectCompanyWebsite({ ...base, ports: sub.ports });
    expect(r.fields[0]).toMatchObject({ status: 'stated' });
    expect(r.fields[0]!.facts.map((f) => f.subsidiary)).toEqual([undefined, 'Quillstone Labs']);
    expect(r.identity.status).toBe('consistent');
  });
  it('says when no registered name, another name or another country is stated', async () => {
    const none = site({ '/': { status: 'ok', url: `${HOST}/`, capture: page('/') } });
    expect((await inspectCompanyWebsite({ ...base, ports: none.ports })).identity.reasons).toEqual(['no_registered_name']);
    const s = site();
    expect((await inspectCompanyWebsite({ ...base, company: { ...acme, name: 'Papaver' }, ports: s.ports })).identity.reasons).toEqual(['name_mismatch']);
  });
});
