import { sha256Hex } from '../../research/sources';
import { normalizeName } from '../compare';
import { businessModel } from '../models';
import { MAX_AGE_MS, assessField, inactiveRegistration, ownObservations } from '../status';
import type { BusinessRecord, Observation } from '../types';
import { validateBusinessRecord } from '../validate';
import { detectChanges, sourcesToRefresh } from './changes';
import type { Classification, Company, View } from './views';

export interface MarketBrief {
  products: string[];
  markets: string[];
  industries: string[];
  partnerCapabilities: string[];
  businessModels?: string[];
}

export interface MarketProposal extends Classification {
  kind: 'direct_competitor' | 'adjacent_competitor' | 'complementary_partner' | 'partner_to_explore';
  digest: string;
  fit: { score: number; criteria: { dimension: string; matched: number; requested: number }[] };
}

export const EMPTY_BRIEF: MarketBrief = { products: [], markets: [], industries: [], partnerCapabilities: [] };
const RULES = 3;
const TERMS = ['products', 'markets', 'industries', 'partnerCapabilities', 'businessModels'] as const;

export function normalizeBrief(input: MarketBrief, now: number): MarketBrief | undefined {
  if (!input || Object.keys(input).some((k) => !(TERMS as readonly string[]).includes(k))) return undefined;
  const result = { ...EMPTY_BRIEF };
  for (const key of TERMS) {
    const entries = key === 'businessModels' ? input[key] ?? [] : input[key];
    if (!Array.isArray(entries) || entries.length > 10 || entries.some((x) => typeof x !== 'string' || x.length > 80 || !x.trim())) return undefined;
    const cleaned = entries.map((x) => x.normalize('NFKC').trim().replace(/\s+/g, ' '));
    if (key === 'businessModels') {
      const codes = cleaned.map(businessModel);
      if (codes.some((code) => !code)) return undefined;
      if (codes.length) result.businessModels = [...new Set(codes.filter((code) => code !== undefined))].sort();
    } else {
      const terms = key === 'markets' ? cleaned.map((x) => x.toUpperCase()) : cleaned;
      result[key] = [...new Map(terms.map((term) => [normalizeName(term), term])).values()];
    }
  }
  if (result.markets.some((x) => !/^[A-Z]{2}$/.test(x))) return undefined;
  const values = [...result.products, ...result.industries, ...result.partnerCapabilities];
  const probe: BusinessRecord = { schemaVersion: 1, id: 'brief', fields: { products: values.map((value, i) => ({ id: `term-${i}`, value, observedAt: now, method: 'owner_entry', sourceType: 'owner', confidence: 'high' })) }, failedLookups: [], kyb: { status: 'not_started' }, individualChecks: [] };
  return validateBusinessRecord(probe, { now }).ok ? result : undefined;
}

function matches(terms: readonly string[], evidence: readonly Observation<string>[]): Observation<string>[] {
  const want = new Set(terms.map(normalizeName));
  return evidence.filter((obs) => want.has(normalizeName(obs.value)));
}

const display = (evidence: readonly Observation<string>[]) => [...new Set(evidence.map((obs) => obs.value))].join(', ');

function fitFor(dimensions: { dimension: string; terms: readonly string[]; evidence: readonly Observation<string>[]; weight: number }[]): MarketProposal['fit'] {
  const criteria = dimensions.filter(({ terms }) => terms.length).map(({ dimension, terms, evidence, weight }) => ({
    dimension, weight, requested: new Set(terms.map(normalizeName)).size,
    matched: new Set(evidence.map((item) => normalizeName(item.value))).size,
  }));
  const total = criteria.reduce((sum, item) => sum + item.weight, 0);
  return {
    score: total ? Math.round(100 * criteria.reduce((sum, item) => sum + item.weight * item.matched / item.requested, 0) / total) : 0,
    criteria: criteria.map(({ dimension, matched, requested }) => ({ dimension, matched, requested })),
  };
}

export async function proposeMarketRoles(record: BusinessRecord, brief: MarketBrief, now: number): Promise<MarketProposal[]> {
  const usable = (field: 'products' | 'markets' | 'industries' | 'businessModels') => ownObservations(record, field, now).filter((o) =>
    (o.sourceType === 'company_website' || o.sourceType === 'registry') && o.confidence !== 'low' && o.method !== 'model_extraction' && now - o.observedAt <= MAX_AGE_MS[o.sourceType]);
  const product = usable('products');
  const competing = matches(brief.products, product);
  const market = matches(brief.markets, usable('markets'));
  const industry = matches(brief.industries, usable('industries'));
  const partner = matches(brief.partnerCapabilities, product);
  const models = matches(brief.businessModels ?? [], usable('businessModels'));
  const hold = inactiveRegistration(record, now).length > 0 || (['legalName', 'registration', 'country'] as const).some((field) => assessField(record, field, now).status === 'conflicting');
  if (hold) return [];
  const rows: MarketProposal[] = [];
  async function add(view: View, kind: MarketProposal['kind'], opportunity: Observation<string>[], reason: string, strong: boolean) {
    const competitor = view === 'competitors';
    const fit = fitFor([
      { dimension: competitor ? 'Products' : 'Partner capabilities', terms: competitor ? brief.products : brief.partnerCapabilities, evidence: opportunity, weight: 50 },
      { dimension: 'Markets', terms: brief.markets, evidence: market, weight: 25 },
      { dimension: 'Industries', terms: brief.industries, evidence: industry, weight: 15 },
      { dimension: 'Business models', terms: brief.businessModels ?? [], evidence: models, weight: 10 },
    ]);
    const evidence = [...opportunity, ...market, ...industry, ...models];
    const citation = (o: Observation<string>) => JSON.stringify([normalizeName(o.value), o.sourceType, o.url, o.method, o.confidence]);
    const unique = [...new Map([...evidence].sort((a, b) => a.observedAt - b.observedAt).map((o) => [citation(o), o])).entries()].sort(([a], [b]) => a.localeCompare(b));
    const overlap = [...new Set(competing.map((o) => o.value))];
    // Only the terms that count here: another part of the brief must not undo a confirmation.
    const asked = [competitor ? brief.products : brief.partnerCapabilities, brief.markets, brief.industries, brief.businessModels ?? []].map((list) => list.map(normalizeName).sort());
    const digest = await sha256Hex(JSON.stringify([RULES, record.id, asked, kind, unique.map(([key]) => key), reason]));
    rows.push({ view, kind, digest, fit, state: 'proposed', confidence: strong ? 'medium' : 'low', observationIds: unique.map(([, o]) => o.id), reason, productOverlap: view === 'competitors' ? overlap : [...new Set(opportunity.map((o) => o.value))] });
  }
  if (competing.length) await add('competitors', market.length ? 'direct_competitor' : 'adjacent_competitor', competing, `Observed product overlap: ${display(competing)}. ${market.length ? `Shared markets: ${display(market)}.` : 'Shared markets need evidence.'}`, market.length > 0);
  if (partner.length) await add('partners', market.length || industry.length ? 'complementary_partner' : 'partner_to_explore', partner, `Observed capabilities: ${display(partner)}. ${market.length ? `Shared markets: ${display(market)}.` : 'Shared markets need evidence.'}${industry.length ? ` Relevant industry: ${display(industry)}.` : ''}`, market.length > 0 || industry.length > 0);
  return rows;
}

export interface MarketDecision { digest: string; verdict: 'confirmed' | 'rejected'; at: number; }
export interface MarketCompany extends Company {
  proposals: MarketProposal[];
  changes: ReturnType<typeof detectChanges>;
  refresh: ReturnType<typeof sourcesToRefresh>;
}

export async function marketCompany(record: BusinessRecord, brief: MarketBrief, decisions: readonly MarketDecision[], since: number, now: number, attributable: boolean): Promise<MarketCompany> {
  const proposals = (attributable ? await proposeMarketRoles(record, brief, now) : []).map((p) => ({ ...p, state: decisions.findLast((d) => d.digest === p.digest)?.verdict ?? p.state }));
  return { record, proposals, classifications: proposals, changes: detectChanges(record, record, since, now), refresh: sourcesToRefresh(record, now) };
}
