/** Location filters over imported listings (#365). What a listing does not state is `unknown`, not a miss. */
import { fold } from '../locale';
import type { JobListing } from '../listing';

const CANTONS: Record<string, string> = {
  ZH: 'zurich|zurigo', BE: 'bern|berne|berna', LU: 'luzern|lucerne|lucerna', UR: 'uri', SZ: 'schwyz|svitto', OW: 'obwalden|obwald', NW: 'nidwalden|nidwald', GL: 'glarus|glaris|glarona', ZG: 'zug|zoug|zugo',
  FR: 'freiburg|fribourg|friburgo', SO: 'solothurn|soleure|soletta', BS: 'basel-stadt|bale-ville|basel|bale|basilea', BL: 'basel-landschaft|baselland|bale-campagne|liestal', SH: 'schaffhausen|schaffhouse|sciaffusa',
  AR: 'appenzell ausserrhoden|herisau', AI: 'appenzell innerrhoden', SG: 'st\\.? ?gallen|saint-gall|san gallo', GR: 'graubunden|grisons|grigioni|chur', AG: 'aargau|argovie|argovia|aarau', TG: 'thurgau|thurgovie|turgovia|frauenfeld',
  TI: 'ticino|tessin|lugano|bellinzona|locarno', VD: 'vaud|waadt|lausanne', VS: 'wallis|valais|vallese|sion|sitten', NE: 'neuchatel|neuenburg', GE: 'genf|geneve|geneva|ginevra', JU: 'jura|delemont',
};

/** Cantons a location names, by code ("8000 Zürich ZH") or by name of the canton or its capital. */
export function cantonsOf(location: string | undefined): string[] {
  if (!location) return [];
  const codes = [...location.matchAll(/(?<=^|[\s,(/])([A-Z]{2})(?=$|[\s,)/])/g)].map((m) => m[1]!).filter((c) => c in CANTONS);
  if (codes.length) return [...new Set(codes)];
  let text = fold(location);
  const out: string[] = [];
  // Longer names first, so that "Basel-Landschaft" is not also "Basel".
  for (const [code, names] of Object.entries(CANTONS).sort(([, a], [, b]) => b.length - a.length)) {
    const re = new RegExp(`(?<![\\p{L}-])(?:${names})(?![\\p{L}-])`, 'gu');
    if (!re.test(text)) continue;
    out.push(code);
    text = text.replace(re, ' ');
  }
  return out.sort();
}

export interface LocationFilter {
  cantons?: readonly string[];
  remote?: readonly ('remote' | 'hybrid' | 'onsite')[];
}

export interface ListingFilter extends LocationFilter {
  location?: string;
  language?: string;
  /** The employer explicitly advertises visa sponsorship for the listing. */
  requireSponsorship?: boolean;
}

/** Countries of the four markets, by their names in the supported listing languages. */
const COUNTRIES = 'AT BE BG CH CY CZ DE DK EE ES FI FR GB GR HR HU IE IS IT LI LT LU LV MT NL NO PL PT RO SE SI SK CA AE US'.split(' ');
let countryNames: Map<string, string> | undefined;
function countryOf(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const plain = (value: string) => fold(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  countryNames ??= new Map([
    ...COUNTRIES.map((code) => [code.toLowerCase(), code] as const),
    ...['en', 'de', 'fr', 'it', 'es', 'ar'].flatMap((language) => {
      const names = new Intl.DisplayNames([language], { type: 'region' });
      return COUNTRIES.map((code) => [plain(names.of(code) ?? code), code] as const);
    }),
    ['uae', 'AE'], ['emirates', 'AE'], ['uk', 'GB'], ['great britain', 'GB'], ['usa', 'US'],
  ]);
  return countryNames.get(plain(text));
}

/** The listing text does not contain the wanted place. A wanted country is refused only when another one is published. */
function inCountry(l: JobListing, wanted: string): boolean | null {
  const country = countryOf(wanted);
  if (!country) return false;
  const last = l.location.raw?.split(/[,(/]/).slice(1).pop()?.replace(/\)\s*$/, '');
  const named = last && last.trim().length > 2 ? countryOf(last) : undefined;
  const published = countryOf(l.location.country) ?? named ?? (l.provenance.market === 'switzerland' && cantonsOf(l.location.raw).length ? 'CH' : undefined);
  return published ? published === country : null;
}

type Criterion = 'published location' | 'canton' | 'work arrangement' | 'published language' | 'visa sponsorship';

/** Returns each selected criterion and what this listing actually states. */
export function filterEvidence(l: JobListing, f: ListingFilter): Partial<Record<Criterion, boolean | null>> {
  const checks: Partial<Record<Criterion, boolean | null>> = {};
  const words = (value: string) => fold(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const wantedLocation = f.location && words(f.location);
  if (wantedLocation) {
    const published = words([l.location.raw, l.location.country].filter(Boolean).join(' '));
    const wantedCantons = l.provenance.market === 'switzerland' ? cantonsOf(f.location) : [];
    const matches = ` ${published} `.includes(` ${wantedLocation} `) || cantonsOf(l.location.raw).some((canton) => wantedCantons.includes(canton));
    checks['published location'] = matches ? true : !published || l.remote === 'remote' ? null : inCountry(l, f.location!);
  }
  if (f.cantons?.length) {
    const cantons = cantonsOf(l.location.raw);
    checks.canton = cantons.length ? cantons.some((code) => f.cantons!.includes(code)) : null;
  }
  if (f.remote?.length) checks['work arrangement'] = l.remote === 'unknown' ? null : f.remote.includes(l.remote);
  if (f.language) checks['published language'] = l.languages.length ? l.languages.some((language) => language.code === f.language) : null;
  if (f.requireSponsorship) checks['visa sponsorship'] = l.sponsorship === 'unknown' ? null : l.sponsorship === 'offered';
  return checks;
}

/** A repost with missing or contradictory evidence stays available for owner review. */
export function filterGroup(listings: readonly JobListing[], filter: ListingFilter): { excluded?: string; review: string[] } {
  const reviews: string[] = [];
  const checks = listings.map((listing) => filterEvidence(listing, filter));
  for (const criterion of Object.keys(checks[0] ?? {}) as Criterion[]) {
    if (checks.every((evidence) => evidence[criterion] === false)) return { excluded: `Does not match the ${criterion} filter.`, review: [] };
    if (!checks.every((evidence) => evidence[criterion] === true)) reviews.push(`Confirm the ${criterion}: the listings give incomplete or conflicting evidence.`);
  }
  return { review: reviews };
}

export function filterListings(listings: readonly JobListing[], f: LocationFilter): { matching: JobListing[]; unknown: JobListing[] } {
  const matching: JobListing[] = [];
  const unknown: JobListing[] = [];
  for (const l of listings) {
    const checks = Object.values(filterEvidence(l, f));
    if (checks.includes(false)) continue;
    (checks.includes(null) ? unknown : matching).push(l);
  }
  return { matching, unknown };
}
