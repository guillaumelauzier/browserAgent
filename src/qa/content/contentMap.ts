/**
 * The content map (#353): what a page shows, in order, each item with its
 * exact words and an ID that stays the same when the page is read again.
 *
 * The ID is made from the item's own words, its type, its landmark and, for a
 * link, its route. Position is not part of it, so adding, removing or moving
 * other content does not change it. Changing the words does: it is then other
 * evidence. Items that are the same in all of these are numbered in order.
 */
import { sha256Hex } from '../../research/orchestration/promptLibrary';
import { stripInvisibleFormatting } from '../../shared/util/text';
import { redactText, routeTemplate } from '../findings/text';
import type { ContentItem, ContentMap, ItemKind, ProofType } from './contract';
import { CERTIFICATE, CLAIM_NUMBER, LOGIN, NAMED_SOURCE, PRICE, TRUST, URGENCY, VAGUE_PROOF, found, isAction, readsAsEnglish } from './english';
import type { RawItem, RawPage } from './pageReader';

export const MAX_QUOTE = 300;

/** Letters only: digits in an ID could read as a phone number when findings are redacted. */
export async function stableId(prefix: 'qce' | 'qcr', parts: readonly unknown[]): Promise<string> {
  const hex = (await sha256Hex(JSON.stringify([`${prefix}1`, ...parts]))).slice(0, 14);
  return `${prefix}_${hex.replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)))}`;
}

const cut = (s: string) => (s.length > MAX_QUOTE ? `${s.slice(0, MAX_QUOTE - 1).replace(/[\ud800-\udbff]$/, '')}…` : s);

/** The words as shown, unless they hold private data: then the redacted text. */
function quoteOf(text: string): string {
  const shown = stripInvisibleFormatting(text).replace(/\s+/g, ' ').trim();
  const plain = shown.normalize('NFKC').replace(/\s+/g, ' ').trim();
  // Room for the whole text: a cut must not hide that something was masked.
  return redactText(shown, 2_500) === plain ? cut(shown) : redactText(shown, MAX_QUOTE);
}

function claimIn(text: string, linked: boolean): { proof: ProofType; sourced: boolean } | undefined {
  if (found(CERTIFICATE, text)) return { proof: 'certification', sourced: true };
  const proof = found(URGENCY, text) ? undefined : found(CLAIM_NUMBER, text) ? 'number' : found(VAGUE_PROOF, text) ? 'claim' : undefined;
  return proof && { proof, sourced: linked || found(NAMED_SOURCE, text) };
}

function describe(raw: RawItem, english: boolean): { kind: ItemKind; proof?: ProofType; sourced?: boolean } {
  const { text } = raw;
  switch (raw.kind) {
    case 'heading':
      return { kind: 'heading', ...(english ? claimIn(text, false) : {}) };
    case 'field':
      return { kind: 'field' };
    case 'button':
      return { kind: 'cta' };
    case 'logo':
      return { kind: 'proof', proof: 'logo', sourced: false };
    case 'testimonial':
      return { kind: 'proof', proof: 'testimonial', sourced: !!raw.attribution };
    case 'link': {
      if (raw.landmark === 'nav') return { kind: 'nav' };
      if (english && LOGIN.test(text)) return { kind: 'link' };
      if (raw.prominent || (english && raw.landmark !== 'footer' && isAction(text))) return { kind: 'cta' };
      return { kind: english && found(TRUST, text) ? 'trust' : 'link' };
    }
    case 'text': {
      if (PRICE.test(text)) return { kind: 'price', ...(english ? claimIn(text, !!raw.links) : {}) };
      if (!english) return { kind: 'text' };
      const claim = claimIn(text, !!raw.links);
      if (claim) return { kind: 'proof', ...claim };
      return { kind: found(TRUST, text) ? 'trust' : 'text' };
    }
  }
}

/** Kinds that depend on wording or styling are not part of the identity. */
const family = (raw: RawItem) => (raw.kind === 'heading' || raw.kind === 'field' ? raw.kind : raw.kind === 'link' || raw.kind === 'button' ? 'action' : 'text');

const target = (href: string | undefined): string => {
  if (href === undefined) return '';
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href)?.[1]?.toLowerCase();
  if (scheme && !scheme.startsWith('http')) return scheme;
  // A relative address is a route too.
  return routeTemplate(scheme || href.startsWith('/') ? href : `/${href}`);
};

const made = new WeakSet<ContentMap>();
/** Whether this very map was made here in this session, and so holds what a page showed. */
export const isContentMap = (map: ContentMap): boolean => made.has(map);

export async function buildContentMap(page: RawPage): Promise<ContentMap> {
  const english = readsAsEnglish(page.items.map((i) => i.text), page.declaredLanguage);
  const seen = new Map<string, number>();
  const items = await Promise.all(
    page.items.map(async (raw, i): Promise<ContentItem> => {
      const quote = quoteOf(raw.text);
      const identity = [family(raw), quote.toLowerCase(), raw.landmark, target(raw.href), raw.field?.type ?? ''];
      const key = JSON.stringify(identity);
      const nth = seen.get(key) ?? 0;
      seen.set(key, nth + 1);
      const attribution = raw.attribution && quoteOf(raw.attribution);
      return Object.freeze({
        id: await stableId('qce', [...identity, nth]),
        quote,
        position: i + 1,
        landmark: raw.landmark,
        ...describe(raw, english),
        ...(raw.level !== undefined ? { level: raw.level } : {}),
        ...(attribution ? { attribution } : {}),
        ...(raw.leadsSomewhere !== undefined ? { leadsSomewhere: raw.leadsSomewhere } : {}),
        ...(raw.field ? { field: Object.freeze({ ...raw.field }) } : {}),
      });
    }),
  );
  const declared = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(page.declaredLanguage) ? page.declaredLanguage : undefined;
  const map: ContentMap = Object.freeze({
    items: Object.freeze(items),
    language: english ? 'en' : 'other',
    ...(declared ? { declaredLanguage: declared } : {}),
    viewport: Object.freeze({ ...page.viewport }),
    truncated: page.truncated,
  });
  made.add(map);
  return map;
}
