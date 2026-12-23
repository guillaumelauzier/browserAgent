import { mentionsRefusedTopic } from './sensitive';
import { oneLine } from './facts';

/**
 * A job listing is untrusted text. It is reduced to a set of words, which can
 * only order facts, and to short quotes, which can only become questions.
 * Nothing here is interpreted, stored or sent anywhere.
 */
const STOP = new Set(
  ('the and for with you your our are will have has from this that who not all any can job role work team years year experience strong good knowledge ability skills skill required must ' +
    'les des une vous nous votre notre avec pour dans par sur est sont qui que poste equipe ans experience bonne ' +
    'los las una con para por del que su sus nuestro equipo anos experiencia ' +
    'der die das und mit fur von ein eine einen wir sie ihre unser ist sind auf bei jahre erfahrung').split(' '),
);

/** Distinct significant words, without accents or case ("c++" and "c#" are kept). */
export function words(text: string): Set<string> {
  const t = text.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase();
  return new Set([...t.matchAll(/[\p{L}\p{N}]+(?:\+\+|#)?/gu)].map((m) => m[0]).filter((w) => (w.length >= 3 || /[+#]$/.test(w)) && !STOP.has(w)));
}

export function overlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n;
}

const MAX_QUOTES = 10;

/** Bulleted lines that share no significant word with any usable fact, as short quotes. */
export function unmatchedRequirements(listing: string, facts: readonly ReadonlySet<string>[]): string[] {
  const out: string[] = [];
  for (const raw of listing.split(/\r?\n/)) {
    const m = /^\s*(?:[-*•·–]|\d{1,2}[.)])\s+(.+)$/.exec(raw);
    const line = m ? oneLine(m[1]) : '';
    const w = words(line);
    if (!w.size || mentionsRefusedTopic(line) || facts.some((f) => overlap(f, w) > 0)) continue;
    out.push(line.length > 160 ? `${line.slice(0, 159)}…` : line);
    if (out.length === MAX_QUOTES) break;
  }
  return out;
}
