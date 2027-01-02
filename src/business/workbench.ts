import { AgentError } from '../shared/types/results';
import { normalizeName, registrationKey, valuesAgree } from './compare';
import { isFull, joinRepeats, makeRoom, supersede } from './history';
import { compareIdentity } from './identity';
import { checkRegistries, emptyLedger, type CheckLedger } from './registry/check';
import { EXTRACT_LIMITS, openExtract, type ExtractColumns } from './registry/extract';
import { decide, reviewQueue, type DecisionInput } from './registry/queue';
import { assessField, kybState, ownObservations } from './status';
import { BUSINESS_FIELDS, REGISTRATION_STATES, type BusinessRecord, type Observation } from './types';
import { validateBusinessRecord } from './validate';
import { checkAddress, hostKey, type ApprovedCompany } from './website/address';
import type { CompanyPageCapture } from './website/capture';
import { extractFacts } from './website/extract';
import { contentKey, DEFAULT_BUDGET, identityOf, summarize, type InspectResult, type ReviewReason } from './website/inspect';
import { kindOf, planPages, type PlannedPage } from './website/pages';
import { addWebsiteFacts } from './website/toRecord';

const STORE = 'businessWorkspaces';
const OWNER_ROLE = 'local-owner';
const MAX_VENTURES = 25;
const MAX_COMPANIES = 100;
const MAX_PAGES = DEFAULT_BUDGET.maxPages;
const MAX_CHECKS = 100;

export interface CompanyProfile extends ApprovedCompany {
  approvedAt: number;
}

export interface CompanyFile {
  profile: CompanyProfile;
  record: BusinessRecord;
  ledger: CheckLedger;
  pages: { url: string; observedAt: number; key: string; identityReasons?: ReviewReason[] }[];
  suggestedPages: PlannedPage[];
  identity: InspectResult['identity'];
}

export interface Venture {
  id: string;
  name: string;
  companies: CompanyFile[];
}

interface Workspaces {
  version: 1;
  ventures: Venture[];
}

export interface CaptureRequest {
  tabId: number;
  url: string;
  refresh?: boolean;
}

export interface ExtractRequest {
  authority: string;
  jurisdiction: string;
  publisherUrl: string;
  version: string;
  date: string;
  columns: ExtractColumns;
  text: string;
  official: boolean;
}

export interface BusinessPorts {
  area: { get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void> };
  capture(tabId: number, url: string): Promise<CompanyPageCapture>;
  now(): number;
  newId(prefix: string): string;
  /** Build-time synthetic fixture mapping. A production workbench uses the actual page address. */
  fixtureAddress?(url: string): string;
}

/**
 * Evidence that a person's decision rests on, which is never dropped. A
 * decision names every reading it showed: one per value is enough for it to
 * stay answered, or a few decisions would fill a field for good.
 */
function citedIds({ record, ledger }: CompanyFile): Set<string> {
  const ids = new Set(record.kyb.status === 'complete' ? record.kyb.review.basis.observationIds : []);
  for (const d of ledger.decisions) {
    if (d.acceptedId) ids.add(d.acceptedId);
    for (const field of BUSINESS_FIELDS) {
      const shown = ((record.fields[field] ?? []) as Observation<never>[]).filter((o) => d.shownIds.includes(o.id));
      shown.filter((o, i) => shown.findIndex((x) => valuesAgree(field, x.value, o.value)) === i).forEach((o) => ids.add(o.id));
    }
  }
  return ids;
}

const invalid = (message: string): never => { throw new AgentError('INVALID_STATE', message, false); };
const firstDomain = (company: ApprovedCompany): string => company.domains[0]!;
const normalizeId = (id: string) => id.normalize('NFKC').trim().toLowerCase();

export function publicSourceAddress(raw: string): URL | undefined {
  if (typeof raw !== 'string' || raw.length > 500) return undefined;
  try {
    const url = new URL(raw);
    const profile = { id: 'public', name: 'Public', domains: [url.hostname] };
    if (url.protocol !== 'https:' || url.search || url.hash || /[@%]/.test(url.pathname) || !checkAddress(url.href, profile).ok) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

/** Business records remain in local storage. All workbench mutations are serialized. */
export class BusinessWorkbench {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly ports: BusinessPorts) {}

  private async load(): Promise<Workspaces> {
    const stored = (await this.ports.area.get(STORE))[STORE];
    if (stored === undefined) return { version: 1, ventures: [] };
    const value = stored as Workspaces;
    if (value?.version !== 1 || !Array.isArray(value.ventures)) return invalid('The local business workspace format is unsupported.');
    return value;
  }

  private mutate<T>(fn: (workspaces: Workspaces) => Promise<T> | T): Promise<T> {
    const pending = this.tail.then(async () => {
      const workspace = await this.load();
      const result = await fn(workspace);
      await this.ports.area.set({ [STORE]: workspace });
      return result;
    });
    this.tail = pending.catch(() => undefined);
    return pending;
  }

  private venture(workspaces: Workspaces, ventureId: string): Venture {
    return workspaces.ventures.find(({ id }) => id === ventureId) ?? invalid('Choose the venture again.');
  }

  private company(workspaces: Workspaces, ventureId: string, companyId: string): CompanyFile {
    return this.venture(workspaces, ventureId).companies.find(({ profile }) => profile.id === companyId) ?? invalid('Choose a company in this venture.');
  }

  private options() {
    return { now: this.ports.now(), newId: this.ports.newId, reviewerRoles: [OWNER_ROLE] };
  }

  async ventures() {
    return (await this.load()).ventures.map(({ id, name, companies }) => ({ id, name, count: companies.length }));
  }

  async get(ventureId: string): Promise<Venture> {
    return this.venture(await this.load(), ventureId);
  }

  async view(ventureId: string, companyId: string) {
    const workspaces = await this.load();
    const company = this.company(workspaces, ventureId, companyId);
    const { now } = this.options();
    const related = this.venture(workspaces, ventureId).companies.filter((other) => other !== company).flatMap((other) => {
      const match = compareIdentity(company.record, other.record, now);
      return match.verdict === 'no_match' || match.verdict === 'different_registration' ? [] : [{ name: other.profile.name, match }];
    });
    return {
      company, related, queue: reviewQueue(company.record, company.ledger, now), kyb: kybState(company.record, now),
      fields: BUSINESS_FIELDS.map((field) => assessField(company.record, field, now)),
    };
  }

  createVenture(name: string) {
    return this.mutate((workspace) => {
      const label = this.label(name);
      if (workspace.ventures.length >= MAX_VENTURES) return invalid('Remove a venture before creating another.');
      if (workspace.ventures.some((v) => normalizeName(v.name) === normalizeName(label))) return invalid('A venture with this name already exists.');
      const venture: Venture = { id: this.ports.newId('venture'), name: label, companies: [] };
      workspace.ventures.push(venture);
      return venture.id;
    });
  }

  private label(label: string): string {
    if (typeof label !== 'string' || label.trim().length > 120 || !label.trim()) return invalid('Provide a business label of up to 120 characters.');
    const { now } = this.options();
    const result = validateBusinessRecord({ schemaVersion: 1, id: 'label', fields: { legalName: [{ id: 'label-obs', value: label.trim(), sourceType: 'owner', observedAt: now, method: 'owner_entry', confidence: 'high' }] }, failedLookups: [], kyb: { status: 'not_started' }, individualChecks: [] }, { now });
    if (!result.ok) return invalid('Use a business label without personal contact or identity data.');
    return label.trim();
  }

  addCompany(ventureId: string, input: { name: string; address: string; country?: string; approved: boolean }) {
    return this.mutate((workspace) => {
      const venture = this.venture(workspace, ventureId);
      if (venture.companies.length >= MAX_COMPANIES) return invalid('Remove a company before adding another.');
      const url = publicSourceAddress(input.address);
      if (!input.approved || !url || url.pathname !== '/') return invalid('Approve the public HTTPS homepage without a path, query or fragment.');
      const domain = hostKey(url.hostname);
      if (venture.companies.some((c) => firstDomain(c.profile) === domain)) return invalid('This domain already belongs to a company in this venture. Review that company first.');
      const name = this.label(input.name);
      const country = input.country?.trim().toUpperCase();
      if (country && !/^[A-Z]{2}$/.test(country)) return invalid('Use a two-letter country code, or leave it empty.');
      const { now, newId } = this.options();
      const profile: CompanyProfile = { id: newId('company'), name, domains: [domain], approvedAt: now, ...(country && { country }) };
      const evidence = { id: newId('owner'), sourceType: 'owner', method: 'owner_entry', confidence: 'high', observedAt: now } as const;
      const record: BusinessRecord = { schemaVersion: 1, id: profile.id, fields: { officialDomain: [{ ...evidence, value: domain }], legalName: [{ ...evidence, id: newId('owner'), value: name }], ...(country && { country: [{ ...evidence, id: newId('owner'), value: country }] }) }, failedLookups: [], kyb: { status: 'not_started' }, individualChecks: [] };
      venture.companies.push({ profile, record, ledger: emptyLedger(), pages: [], suggestedPages: [], identity: { status: 'needs_review', reasons: ['no_registered_name'] } });
      return profile.id;
    });
  }

  remove(ventureId: string, companyId?: string) {
    return this.mutate((workspace) => {
      if (companyId === undefined) workspace.ventures = workspace.ventures.filter((v) => v.id !== ventureId);
      else {
        const v = this.venture(workspace, ventureId);
        v.companies = v.companies.filter((c) => c.profile.id !== companyId);
      }
      return true as const;
    });
  }

  capture(ventureId: string, companyId: string, input: CaptureRequest) {
    return this.mutate(async (workspace) => {
      const file = this.company(workspace, ventureId, companyId);
      const { profile } = file;
      const { now, newId } = this.options();
      const toAddress = (url: string) => this.ports.fixtureAddress?.(url) ?? url;
      const address = publicSourceAddress(toAddress(input.url));
      const others = this.venture(workspace, ventureId).companies.map((x) => x.profile);
      if (!address || !checkAddress(address.href, profile, others).ok || hostKey(address.hostname) !== firstDomain(profile) || !Number.isInteger(input.tabId)) return invalid('Choose the approved public company page. Its host must match this company and its address must be public.');
      const prior = file.pages.find(({ url }) => url === address.href);
      if (prior && !input.refresh && now - prior.observedAt < DEFAULT_BUDGET.freshForMs) return { added: 0, reused: true };
      if (!prior && file.pages.length >= MAX_PAGES) return invalid('This company has six captured pages. Revisit one of the recorded pages to refresh it.');
      const result = await this.ports.capture(input.tabId, input.url);
      if (result.status === 'challenge') return invalid('The website requires human verification. Complete it yourself on the site, then choose the page again.');
      if (result.status === 'login') return invalid('This page contains sign-in controls. Choose an unauthenticated public page.');
      if (result.status !== 'ready' || result.page.truncated || !result.page.lines.length) return invalid('The public page was incomplete or too large. Wait for it, or choose another page.');
      const page = result.page;
      if (toAddress(page.url) !== address.href) return invalid('The page changed after selection. Choose the open page again.');
      const canonical = page.canonical && publicSourceAddress(toAddress(page.canonical));
      const unapprovedCanonical = !!page.canonical && (!canonical || hostKey(canonical.hostname) !== firstDomain(profile));
      const kind = kindOf({ text: '', href: address.href }) ?? 'home';
      const extraction = extractFacts({ ...page, url: address.href }, { page: kind, domains: profile.domains, observedAt: new Date(now).toISOString() });
      const identity = identityOf(profile, extraction.facts, new Set(unapprovedCanonical ? ['canonical_unapproved'] : []));
      // A product page often omits the legal name. Only a recent, strong company statement can cover that gap.
      const knownName = ownObservations(file.record, 'legalName', now).some((x) => x.sourceType === 'company_website' && x.url !== address.href && x.confidence === 'high' && now - x.observedAt <= DEFAULT_BUDGET.freshForMs && !file.pages.find((entry) => entry.url === x.url)?.identityReasons?.length);
      const reasons = identity.reasons.filter((r) => r !== 'no_registered_name' || !knownName);
      const pageIdentity = { reasons, status: reasons.length ? 'needs_review' : 'consistent' } as const;
      const fields = summarize(extraction.facts);
      const cited = citedIds(file);
      makeRoom(file.record, Math.max(0, ...fields.map((f) => f.facts.length)), cited);
      const mapped = addWebsiteFacts(file.record, profile, { companyId, identity: pageIdentity, fields, pages: [], records: [], withheld: extraction.withheld, stopped: 'page_budget', notOpened: [], requests: 1, ms: 0 }, { now, newId });
      if (!mapped.ok) return invalid('The company evidence could not be saved.');
      const refused = mapped.leftOut.some(({ reason }) => reason === 'not_accepted');
      if (refused && isFull(mapped.record)) return invalid('This company has reached the evidence limit for one field. Nothing from this page was saved, and the earlier evidence is unchanged.');
      // A complete, attributable recapture replaces every claim from this exact address, any other one only what it repeats.
      supersede(mapped.record, address.href, now, !!prior && !reasons.length && !refused);
      joinRepeats(mapped.record, cited);
      file.record = mapped.record;
      const key = contentKey(page);
      const changed = prior ? prior.key !== key : undefined;
      const captured = { url: address.href, observedAt: now, key, identityReasons: reasons };
      if (prior) Object.assign(prior, captured);
      else file.pages.push(captured);
      // The order of reading does not matter: a name found later also covers the pages before it.
      const named = ownObservations(file.record, 'legalName', now).some((x) => x.sourceType === 'company_website' && x.confidence === 'high' && now - x.observedAt <= DEFAULT_BUDGET.freshForMs && !file.pages.find((entry) => entry.url === x.url)?.identityReasons?.length);
      if (named) for (const entry of file.pages) entry.identityReasons = (entry.identityReasons ?? []).filter((r) => r !== 'no_registered_name');
      const identityReasons = [...new Set(file.pages.flatMap((entry) => entry.identityReasons ?? []))];
      file.identity = { reasons: identityReasons, status: identityReasons.length ? 'needs_review' : 'consistent' };
      const links = page.links.map((link) => ({ ...link, href: toAddress(link.href) }));
      file.suggestedPages = [...new Map([...file.suggestedPages, ...planPages({ ...page, links }, profile, others)].filter(({ url }) => publicSourceAddress(url) && hostKey(new URL(url).hostname) === firstDomain(profile)).map((item) => [item.kind, item])).values()];
      return { added: mapped.added, reused: false, ...(changed !== undefined && { changed }) };
    });
  }

  registry(ventureId: string, companyId: string, input: ExtractRequest) {
    return this.mutate(async (workspace) => {
      const company = this.company(workspace, ventureId, companyId);
      const { now, newId, reviewerRoles } = this.options();
      if (company.ledger.checks.length >= MAX_CHECKS) return invalid('This company has reached the registry history limit.');
      const url = publicSourceAddress(input.publisherUrl);
      const authority = normalizeId(input.authority);
      const jurisdiction = input.jurisdiction.toUpperCase().trim();
      const date = Date.parse(input.date);
      const columns = input.columns;
      if (!input.official || !url || checkAddress(url.href, company.profile).ok || !/^[a-z][a-z0-9-]{0,59}$/.test(authority) || !/^[A-Z]{2}(?:-[A-Z0-9]{1,6})?$/.test(jurisdiction) || !/^\d{4}-\d{2}-\d{2}$/.test(input.date) || !Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== input.date || !/^[A-Za-z0-9. _-]{1,60}$/.test(input.version) || typeof input.text !== 'string' || input.text.length > EXTRACT_LIMITS.bytes || !columns?.number || !columns.legalName) return invalid('Confirm the official registry extract and provide its source, jurisdiction, edition, valid date and required columns.');
      const source = { authority, jurisdiction, access: 'official_extract', paid: false, publisherUrl: url.href, approval: { role: OWNER_ROLE, at: now } } as const;
      const extract = openExtract({ source, text: input.text, columns, statuses: Object.fromEntries(REGISTRATION_STATES.map((state) => [state.replaceAll('_', ' '), state])), asOf: date, sourceVersion: input.version, now });
      if (!extract.ok) return invalid('The extract does not match the selected columns or date.');
      const checked = await checkRegistries(company.record, company.ledger, { now, newId, reviewerRoles, adapters: [extract.adapter] });
      const joined = (checked.record.fields.registration ?? []).filter((obs) => obs.sourceType === 'registry' && !(company.record.fields.registration ?? []).some((previous) => previous.id === obs.id));
      if (joined.some((obs) => this.registrationInUse(workspace, ventureId, company, registrationKey(obs.value)))) return invalid('That registration is already recorded for another company in this venture. Resolve the duplicate first.');
      company.record = checked.record;
      company.ledger = checked.ledger;
      return { rows: extract.rows, skipped: extract.skipped };
    });
  }

  individualReview(ventureId: string, companyId: string, requested: boolean) {
    return this.mutate((workspace) => {
      const company = this.company(workspace, ventureId, companyId);
      if (typeof requested !== 'boolean') return invalid('Choose whether to open or remove the individual review reminder.');
      const isReminder = (check: BusinessRecord['individualChecks'][number]) => check.status === 'not_started' && !check.provider;
      if (requested && !company.record.individualChecks.some(isReminder)) {
        company.record.individualChecks.push({ id: this.ports.newId('individual-review'), status: 'not_started' });
      } else if (!requested) company.record.individualChecks = company.record.individualChecks.filter((check) => !isReminder(check));
      return true as const;
    });
  }

  private registrationInUse(workspace: Workspaces, ventureId: string, company: CompanyFile, key: string | undefined): boolean {
    return !!key && this.venture(workspace, ventureId).companies.some((other) => other !== company && ownObservations(other.record, 'registration', this.ports.now()).some((obs) => obs.confidence !== 'low' && registrationKey(obs.value) === key));
  }

  decision(ventureId: string, companyId: string, input: Omit<DecisionInput, 'reviewerRole'>) {
    return this.mutate((workspace) => {
      const company = this.company(workspace, ventureId, companyId);
      if (company.ledger.decisions.length >= MAX_CHECKS) return invalid('This company has reached the review history limit.');
      const candidate = company.ledger.candidates.find((c) => input.evidenceIds.includes(c.id));
      if (input.verdict === 'same_entity' && candidate) {
        const duplicate = this.registrationInUse(workspace, ventureId, company, registrationKey(candidate.entry.registration));
        if (duplicate) return invalid('That registration is already recorded for another company in this venture. Resolve the duplicate first.');
      }
      const result = decide(company.record, company.ledger, { ...input, reviewerRole: OWNER_ROLE }, this.options());
      if (!result.ok) return invalid('The review item or evidence changed. Review the current item and provide a short note.');
      company.record = result.record;
      company.ledger = result.ledger;
      return true as const;
    });
  }
}
