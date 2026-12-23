/** Runs the inspection over the synthetic sites and scores it against their answer key. */
// @ts-expect-error jsdom ships no types and the project does not depend on them.
import { JSDOM } from 'jsdom';
import { capturePage } from '../../../src/business/website/capture';
import { normAddress, normName, type WebsiteFact } from '../../../src/business/website/extract';
import { inspectCompanyWebsite, type InspectPorts, type InspectResult } from '../../../src/business/website/inspect';
import type { SiteTruth, SyntheticSite } from './sites';

export function sitePorts(site: SyntheticSite, opened: string[] = []): InspectPorts {
  return {
    now: Date.now,
    sleep: async () => undefined,
    async open(url) {
      opened.push(url);
      const page = site.pages[new URL(url).pathname];
      if (!page) return { status: 'not_found' };
      const at = 'redirect' in page ? page.redirect : url;
      const html = 'redirect' in page ? '<p>Falsche Gruppe GmbH</p>' : (page.late ?? page.html);
      const dom = new JSDOM(html, { url: at });
      const capture = capturePage(dom.window.document);
      dom.window.close();
      return { status: 'ok', url: at, capture };
    },
  };
}

export interface FieldScore {
  expected: number;
  returned: number;
  correct: number;
}
export type Scores = Record<keyof SiteTruth, FieldScore>;

/** What a reviewer would see first: visible facts, or markup when nothing is visible. */
export function shown(facts: readonly WebsiteFact[]): WebsiteFact[] {
  const visible = facts.filter((f) => f.method !== 'structured_data');
  return visible.length ? visible : [...facts];
}

const key = (field: keyof SiteTruth, v: string) => (field === 'registered_name' || field === 'offering' ? normName(v) : field === 'address' ? normAddress(v) : v);
const got = (f: WebsiteFact) => (f.field === 'price' ? `${f.price!.item ?? ''}|${f.price!.amount}|${f.price!.currency}|${f.price!.unit ?? ''}` : f.normalized);

export async function runSites(sites: readonly SyntheticSite[]) {
  const fields = Object.keys(sites[0]!.truth) as (keyof SiteTruth)[];
  const scores = Object.fromEntries(fields.map((f) => [f, { expected: 0, returned: 0, correct: 0 }])) as Scores;
  const misses: string[] = [];
  const results: { site: SyntheticSite; result: InspectResult; opened: string[] }[] = [];
  for (const site of sites) {
    const opened: string[] = [];
    const result = await inspectCompanyWebsite({ company: site.company, others: sites.map((s) => s.company), policy: { allowed: true }, ports: sitePorts(site, opened) });
    results.push({ site, result, opened });
    for (const field of fields) {
      const want = new Set(site.truth[field].map((v) => key(field, v)));
      const have = new Set(shown(result.fields.find((f) => f.field === field)!.facts).map(got));
      const s = scores[field];
      s.expected += want.size;
      s.returned += have.size;
      for (const h of have) {
        if (want.has(h)) s.correct++;
        else misses.push(`${site.company.id} ${site.lang} ${site.trait} ${field}: unexpected ${h}`);
      }
      for (const w of want) if (!have.has(w)) misses.push(`${site.company.id} ${site.lang} ${site.trait} ${field}: missing ${w}`);
    }
  }
  return { scores, misses, results };
}
