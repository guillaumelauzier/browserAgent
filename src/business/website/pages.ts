/** Choosing the few pages of a company website worth reading (#367): by link label and path, in several languages. */
import { checkAddress, type ApprovedCompany } from './address';
import type { PageCapture } from './capture';

export type PageKind = 'home' | 'legal' | 'contact' | 'about' | 'products' | 'pricing';

/** Reading order: the pages that identify the entity come first, so a small budget still answers "who is this". */
export const PAGE_ORDER: readonly PageKind[] = ['home', 'legal', 'contact', 'about', 'pricing', 'products'];

/** Whole words only; `\b` does not know accented letters. */
export const words = (src: string) => new RegExp(`(?<![\\p{L}\\d])(?:${src})(?![\\p{L}\\d])`, 'iu');

const LABELS: readonly [Exclude<PageKind, 'home'>, RegExp][] = [
  ['legal', words(String.raw`impressum|imprint|legal[- ]?(?:notice|information|info|entity)?|mentions[- ]l[ée]gales|note[- ]legali|dati[- ]societari|aviso[- ]legal|colofon|juridische[- ]informatie|company[- ](?:details|information)|aviso|anbieterkennzeichnung`)],
  ['pricing', words(String.raw`pricing|prices?|plans?|preise?|tarife?|tarifs?|prix|prezzi|listino|precios|prijzen|tarieven`)],
  ['contact', words(String.raw`contacts?|contact[- ]us|kontakt|contactez[- ]nous|nous[- ]contacter|contatti|contacto|contatto`)],
  ['about', words(String.raw`about(?:[- ]us)?|company|who[- ]we[- ]are|[üu]e?ber[- ]uns|unternehmen|[àa][- ]propos|qui[- ]sommes[- ]nous|chi[- ]siamo|azienda|sobre[- ]nosotros|qui[ée]nes[- ]somos|over[- ]ons`)],
  ['products', words(String.raw`products?|services?|solutions?|produkte?|leistungen|l[öo]e?sungen|produits?|prodotti|servizi|soluzioni|productos|servicios|producten|diensten`)],
];
/** Labels that contain a wanted word but lead elsewhere. */
const NOT_THESE = words(String.raw`privacy|datenschutz|cookies?|confidentialit[ée]|terms|agb|careers?|jobs?|karriere|press|blog|news|support|status|investor`);

export function kindOf(link: { text: string; href: string }): Exclude<PageKind, 'home'> | undefined {
  let path = '';
  try {
    path = decodeURIComponent(new URL(link.href).pathname).replace(/\.[a-z]+$/i, '');
  } catch {
    return undefined;
  }
  const last = path.split('/').filter(Boolean).pop() ?? '';
  if (NOT_THESE.test(link.text) || NOT_THESE.test(last)) return undefined;
  // A long label is a teaser ("Read how our products help…"), not navigation.
  if (link.text.length <= 40) for (const [kind, re] of LABELS) if (re.test(link.text)) return kind;
  for (const [kind, re] of LABELS) if (re.test(last)) return kind;
  return undefined;
}

export interface PlannedPage {
  kind: PageKind;
  url: string;
}

/** One page per kind from a page's links, in reading order; the shallowest address wins. Only addresses the company check accepts. */
export function planPages(from: PageCapture, company: ApprovedCompany, others: readonly ApprovedCompany[] = []): PlannedPage[] {
  const best = new Map<PageKind, { url: string; depth: number }>();
  for (const l of from.links) {
    const kind = kindOf(l);
    if (!kind) continue;
    const c = checkAddress(l.href, company, others);
    if (!c.ok) continue;
    const depth = new URL(c.url).pathname.split('/').filter(Boolean).length;
    const had = best.get(kind);
    if (!had || depth < had.depth) best.set(kind, { url: c.url, depth });
  }
  return PAGE_ORDER.flatMap((kind) => (best.has(kind) ? [{ kind, url: best.get(kind)!.url }] : []));
}
