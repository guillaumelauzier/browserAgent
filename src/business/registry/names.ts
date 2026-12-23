/** How close two company names are. A hint for a reviewer, never proof of identity. */
import { normalizeName } from '../compare';

export type NameMatch = 'same' | 'legal_form_differs' | 'similar' | 'different';

const FORMS = new Set(
  'ltd limited llc llp lp inc incorporated corp corporation co company plc gmbh ag kg ohg ug mbh se sa sas sarl srl spa bv nv ab as asa oy oyj aps sl slu lda ltda ltee pty pte kk'.split(' '),
);

/** Words of a name without legal forms, accents and punctuation. All words are kept when only a legal form remains. */
export function nameWords(name: string): string[] {
  const plain = normalizeName(name).normalize('NFKD').replace(/\p{M}/gu, '');
  const words = plain.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const core = words.filter((w) => !FORMS.has(w));
  return core.length ? core : words;
}

/** Is the edit distance at most one? */
function nearlyEqual(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < Math.min(a.length, b.length) - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  return Math.max(a.length, b.length) - i - j <= 1;
}

export function compareNames(a: string, b: string): NameMatch {
  if (normalizeName(a) === normalizeName(b)) return 'same';
  const [x, y] = [nameWords(a), nameWords(b)];
  if (x.length && x.join(' ') === y.join(' ')) return 'legal_form_differs';
  const [joinedX, joinedY] = [x.join(''), y.join('')];
  if (joinedX === joinedY || (Math.min(joinedX.length, joinedY.length) >= 6 && nearlyEqual(joinedX, joinedY))) return 'similar';
  const shared = new Set(x.filter((w) => y.includes(w))).size;
  return shared > 0 && shared / new Set([...x, ...y]).size >= 0.5 ? 'similar' : 'different';
}
