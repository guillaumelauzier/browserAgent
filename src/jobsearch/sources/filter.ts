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

export function filterListings(listings: readonly JobListing[], f: LocationFilter): { matching: JobListing[]; unknown: JobListing[] } {
  const matching: JobListing[] = [];
  const unknown: JobListing[] = [];
  for (const l of listings) {
    const cantons = cantonsOf(l.location.raw);
    const checks = [
      f.cantons?.length ? (cantons.length ? cantons.some((c) => f.cantons!.includes(c)) : undefined) : true,
      f.remote?.length ? (l.remote === 'unknown' ? undefined : f.remote.includes(l.remote)) : true,
    ];
    if (checks.includes(false)) continue;
    (checks.includes(undefined) ? unknown : matching).push(l);
  }
  return { matching, unknown };
}
