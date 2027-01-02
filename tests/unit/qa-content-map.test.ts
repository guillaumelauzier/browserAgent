import { beforeEach, describe, expect, it } from 'vitest';
import { buildContentMap, MAX_QUOTE } from '../../src/qa/content/contentMap';
import { MAX_ITEMS, readPage } from '../../src/qa/content/pageReader';
import type { ContentMap } from '../../src/qa/content/contract';
import { mapOf } from '../fixtures/qa/content/calibrate';
import { GERMAN_PAGE, PAGES } from '../fixtures/qa/content/pages';

const body = (html: string) => mapOf(`<!doctype html><html lang="en"><body>${html}</body></html>`);
const item = (map: ContentMap, words: string) => map.items.find((i) => i.quote.includes(words))!;

beforeEach(() => {
  document.documentElement.innerHTML = '';
});

describe('what is read', () => {
  it('maps headings, menu, actions in order, prices, proof, trust cues and fields', async () => {
    const map = await mapOf(PAGES.ledger);
    expect(item(map, 'Send invoices and get paid')).toMatchObject({ kind: 'heading', level: 1 });
    expect(item(map, 'Pricing')).toMatchObject({ kind: 'nav', landmark: 'nav' });
    expect(map.items.filter((i) => i.kind === 'cta').map((i) => i.quote)).toEqual(['Start free trial', 'Create account']);
    expect(item(map, '$49')).toMatchObject({ kind: 'price' });
    expect(item(map, 'Get paid 40%')).toMatchObject({ kind: 'proof', proof: 'number', sourced: false });
    expect(item(map, 'Privacy policy')).toMatchObject({ kind: 'trust', landmark: 'footer' });
    expect(item(map, 'Work email').field).toEqual({ type: 'email', required: true, labelled: true, explained: false, preselected: false, form: 1 });
    expect(item(map, 'Company').field).toMatchObject({ labelled: false });
    expect(map.items.map((i) => i.position)).toEqual(map.items.map((_, i) => i + 1));

    const other = await mapOf(PAGES.quarry);
    expect(other.items.filter((i) => i.proof).map((i) => [i.proof, i.sourced])).toEqual([['certification', true], ['number', true], ['logo', false], ['logo', false]]);
    expect(item(await mapOf(PAGES.cleanpath), 'We closed the month')).toMatchObject({ proof: 'testimonial', sourced: true, attribution: 'Avery Fictional, finance manager at Example Bakery' });
  });

  it('leaves out hidden content and what the visitor typed or ticked', async () => {
    document.body.innerHTML = `<p>Shown</p><p hidden>Secret one</p><p style="display:none">Secret two</p><p aria-hidden="true">Secret three</p>
      <p>Before <span style="visibility:hidden">Secret four</span>after</p>
      <label for="a">Name</label><input id="a"><label for="t">Note</label><textarea id="t"></textarea><label><input type="checkbox" id="c"> Send me news</label><div contenteditable="true">Secret five</div>`;
    (document.getElementById('a') as HTMLInputElement).value = 'Secret six';
    (document.getElementById('t') as HTMLTextAreaElement).value = 'Secret seven';
    (document.getElementById('c') as HTMLInputElement).checked = true;
    const map = await buildContentMap(readPage(document));
    expect(JSON.stringify(map)).not.toContain('Secret');
    expect(map.items.map((i) => i.quote)).toEqual(['Shown', 'Before after', 'Name', 'Note', 'Send me news']);
    expect(item(map, 'Send me news').field!.preselected).toBe(false);
  });

  it('reads open shadow content in place, and joined inline text as one sentence', async () => {
    document.body.innerHTML = '<p>First <b>bold</b> and <a href="/x">a link</a>.</p><div id="h"><span>slotted</span></div>';
    document.getElementById('h')!.attachShadow({ mode: 'open' }).innerHTML = '<p>Inside <slot></slot></p>';
    const map = await buildContentMap(readPage(document));
    expect(map.items.map((i) => i.quote)).toContain('First bold and a link.');
    expect(map.items.map((i) => i.quote).join('|')).toMatch(/Inside.*slotted/);
  });

  it('tells links that lead nowhere from links a script may handle', async () => {
    const map = await body('<h1 id="here">Title</h1><a class="btn" href="#">One</a><a class="btn" href="#here">Two</a><a class="btn" href="#gone">Three</a><a class="btn" href="#/route">Four</a><a class="btn" href="#" onclick="go()">Five</a><a class="btn" href="javascript:void(0)">Six</a><a class="btn" href="/x">Seven</a>');
    expect(map.items.slice(1).map((i) => i.leadsSomewhere)).toEqual([false, true, false, undefined, undefined, false, true]);
  });

  it('resolves native fragments using the actual destination and accepts only legitimate legacy targets', async () => {
    const map = await body('<h1 id="ready">Title</h1><a name="legacy"></a><input name="unrelated"><a class="btn" href="#legacy">Legacy</a><a class="btn" href="#unrelated">Wrong kind</a><a class="btn" href="#ready:~:text=Title">Text fragment</a><a class="btn" href="#TOP">Top</a><a class="btn" href="#%2Fclient">Router</a>');
    expect(['Legacy', 'Wrong kind', 'Text fragment', 'Top', 'Router'].map((quote) => item(map, quote).leadsSomewhere)).toEqual([true, false, undefined, true, undefined]);
    const help = await mapOf('<html lang="en"><head><base href="https://guide.example.test/help"></head><body><a class="btn" href="#help">Read help</a></body></html>');
    expect(item(help, 'Read help').leadsSomewhere).toBe(true);
  });

  it('does not count missing label references or placeholders as field labels', async () => {
    const map = await body('<p id="good" hidden>Reference label</p><input aria-labelledby="no-such-id" placeholder="Placeholder"><input aria-labelledby="good">');
    expect(item(map, 'Placeholder').field?.labelled).toBe(false);
    expect(item(map, 'Reference label').field?.labelled).toBe(true);
  });

  it('keeps the exact words, cuts long text and masks private data', async () => {
    const map = await body(`<p>Café ½ price™ … “quoted”</p><p>Write to jo@example.com today</p><p>${'long words '.repeat(100)}</p>`);
    expect(map.items[0]!.quote).toBe('Café ½ price™ … “quoted”');
    expect(map.items[1]!.quote).toBe('Write to [email] today');
    expect(map.items[2]!.quote).toHaveLength(MAX_QUOTE);
    expect(map.items[2]!.quote.endsWith('…')).toBe(true);
  });

  it('says when the page was too long to read whole', async () => {
    const map = await body('<p>Line</p>'.repeat(MAX_ITEMS + 5));
    expect(map.truncated).toBe(true);
    expect(map.items).toHaveLength(MAX_ITEMS);
  });
});

describe('evidence IDs', () => {
  const ids = (m: ContentMap) => new Map(m.items.map((i) => [i.quote, i.id]));

  it('are the same when the page is read again', async () => {
    expect((await mapOf(PAGES.ledger)).items).toEqual((await mapOf(PAGES.ledger)).items);
  });

  it('survive unrelated content, order, styling and link parameters', async () => {
    const before = ids(await mapOf(PAGES.ledger));
    const changed = PAGES.ledger
      .replace('<h1>', '<p>A new line above everything</p><h1>')
      .replace('<li>Webhook for every status change</li>', '')
      .replace('class="btn btn-primary"', 'class="btn big"')
      .replace('<div><h3>Solo</h3><p>$12 per month</p><p>Setup fee applies.</p></div>', '')
      .replace('<p>Only 3 spots', '<div><h3>Solo</h3><p>$12 per month</p><p>Setup fee applies.</p></div><p>Only 3 spots')
      .replace('href="/privacy"', 'href="/privacy?ref=footer"');
    const after = ids(await mapOf(changed));
    for (const [quote, id] of before) if (!quote.startsWith('Webhook')) expect(after.get(quote), quote).toBe(id);
  });

  it('change with the words, and tell equal items apart', async () => {
    const a = await body('<p>Same words</p><p>Same words</p><p>Other words</p>');
    expect(new Set(a.items.map((i) => i.id)).size).toBe(3);
    const b = await body('<p>Same words</p><p>Same words</p><p>Different words</p>');
    expect(b.items[2]!.id).not.toBe(a.items[2]!.id);
    expect(b.items[0]!.id).toBe(a.items[0]!.id);
  });
});

describe('language', () => {
  it('goes by the words, not only by the declared language', async () => {
    expect((await mapOf(GERMAN_PAGE)).language).toBe('other');
    expect((await mapOf(GERMAN_PAGE.replace('lang="de"', 'lang="en"'))).language).toBe('other');
    for (const p of [PAGES.ledger, PAGES.course, PAGES.forms]) expect((await mapOf(p.replace('lang="en"', 'lang="de"'))).language).toBe('en');
    // Too short to tell, so the declared language counts.
    expect((await mapOf(PAGES.soon)).language).toBe('en');
    expect((await mapOf(PAGES.soon.replace('lang="en"', ''))).language).toBe('other');
  });

  it.each([
    ['nl', 'Wij maken de boekhouding voor kleine bedrijven eenvoudig. Stuur een factuur of een offerte en wij doen de rest, want u heeft het al druk genoeg met uw werk.'],
    ['fr', 'Nous tenons la comptabilité des petites entreprises. Envoyez une facture ou un devis et nous faisons le reste, parce que vous avez déjà assez de travail avec vos clients.'],
    ['es', 'Llevamos la contabilidad de las pequeñas empresas. Envía una factura o un presupuesto y nosotros hacemos el resto, porque ya tienes bastante trabajo con tus clientes.'],
  ])('does not read %s as English', async (_l, text) => {
    expect((await body(`<p>${text}</p>`)).language).toBe('other');
  });
});
