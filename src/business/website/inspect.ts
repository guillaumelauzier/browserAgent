/**
 * One bounded, read-only inspection of an approved company website (#367).
 *
 * The caller supplies how a page is opened (`InspectPorts.open`); this module
 * decides which addresses are opened, in what order and when to stop. It
 * never opens an address outside the approved domains, never retries a
 * refusal, and hands a login or a human-verification page to the owner.
 * Contradictions and gaps are part of the result, not errors.
 */
import { compareNames, nameWords } from '../registry/names';
import { checkAddress, type AddressRefusal, type ApprovedCompany } from './address';
import type { PageCapture } from './capture';
import { extractFacts, normName, SINGLE_VALUED, type FactField, type WebsiteFact } from './extract';
import { planPages, type PageKind } from './pages';

export interface SitePolicy {
  /** The owner's decision for this source. Without it nothing is opened. */
  allowed: boolean;
  /** Path prefixes that must not be opened (for example from the site's robots.txt). */
  disallowedPaths?: readonly string[];
  /** Shortest wait between two page openings. */
  minDelayMs?: number;
}

export interface InspectBudget {
  maxPages: number;
  maxMs: number;
  /** A page read more recently than this is reused without a request. */
  freshForMs: number;
}

export const DEFAULT_BUDGET: Readonly<InspectBudget> = Object.freeze({ maxPages: 6, maxMs: 60_000, freshForMs: 7 * 86_400_000 });

export type OpenResult =
  /** `url`: the address the browser ended on, after redirects. */
  | { status: 'ok'; url: string; capture: PageCapture }
  | { status: 'not_found' | 'denied' | 'challenge' | 'login' | 'download' | 'unavailable'; url?: string };

export interface InspectPorts {
  /** Opens one address and reads it once rendered. Must respect the signal. */
  open(url: string, signal: AbortSignal): Promise<OpenResult>;
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** What is kept of a page, so a later run can skip it while it is fresh. */
export interface PageRecord {
  kind: PageKind;
  /** The planned address. */
  requestedUrl: string;
  url: string;
  checkedAt: string;
  /** Changes when the visible text, links or markup change. */
  contentKey: string;
  facts: WebsiteFact[];
  next: { kind: PageKind; url: string }[];
  canonicalReview?: AddressRefusal;
}

export type PageOutcome =
  | { kind: PageKind; url: string; status: 'read'; changed: boolean }
  | { kind: PageKind; url: string; status: 'reused' }
  | { kind: PageKind; url: string; status: 'not_found' | 'denied' | 'challenge' | 'login' | 'download' | 'unavailable' | 'disallowed' }
  | { kind: PageKind; url: string; status: 'refused'; reason: AddressRefusal; host?: string };

export type StopReason = 'done' | 'not_allowed' | 'page_budget' | 'time_budget' | 'denied' | 'challenge' | 'login' | 'cancelled' | 'start_refused';

export type ReviewReason = 'name_mismatch' | 'country_mismatch' | 'several_names' | 'several_countries' | 'no_registered_name' | 'redirect_to_unapproved' | 'canonical_unapproved' | 'ambiguous_domain';

export interface FieldSummary {
  field: FactField;
  /** `conflicting`: the company states different values for a field that has one. Never resolved here. */
  status: 'stated' | 'conflicting' | 'not_found';
  facts: WebsiteFact[];
}

export interface InspectResult {
  companyId: string;
  /** Whether the pages fit the approved company. `consistent` is not a verification of the entity. */
  identity: { status: 'consistent' | 'needs_review'; reasons: ReviewReason[] };
  fields: FieldSummary[];
  pages: PageOutcome[];
  records: PageRecord[];
  withheld: { personalEmail: number; foreignEmail: number; mobilePhone: number };
  stopped: StopReason;
  /** Pages that were planned but not opened. */
  notOpened: { kind: PageKind; url: string }[];
  requests: number;
  ms: number;
}

const FIELDS: readonly FactField[] = ['registered_name', 'trading_name', 'registration_number', 'vat_number', 'address', 'email', 'phone', 'offering', 'industry', 'market', 'business_model', 'price'];

/** FNV-1a over what the extraction reads. A change hint, not a security hash. */
export function contentKey(c: PageCapture): string {
  let h = 0x811c9dc5;
  for (const s of [c.canonical ?? '', c.siteName ?? '', ...c.lines.map(({ heading, text }) => JSON.stringify([heading, text])), ...c.links.map(({ text, href }) => JSON.stringify([text, href])), ...c.jsonLd]) {
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
    h = Math.imul(h ^ 0x1f, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Registers a company may hold more than one number in (France names the same number under RCS and SIREN). */
const conflictKey = (f: WebsiteFact) => (f.field === 'registration_number' ? `${f.subsidiary ?? ''}|${f.authority === 'SIREN' ? 'RCS' : (f.authority ?? '')}` : (f.subsidiary ?? ''));

/** Two spellings of one value: equal, or one address that only adds detail to the other. */
const sameValue = (a: WebsiteFact, b: WebsiteFact) => a.normalized === b.normalized || (a.field === 'address' && (a.normalized.includes(b.normalized) || b.normalized.includes(a.normalized)));

export function summarize(facts: readonly WebsiteFact[]): FieldSummary[] {
  return FIELDS.map((field) => {
    const mine = facts.filter((f) => f.field === field);
    if (!mine.length) return { field, status: 'not_found', facts: [] };
    const conflicting = SINGLE_VALUED.has(field) && mine.some((a) => mine.some((b) => conflictKey(a) === conflictKey(b) && !sameValue(a, b)));
    return { field, status: conflicting ? 'conflicting' : 'stated', facts: mine };
  });
}

export function identityOf(company: ApprovedCompany, facts: readonly WebsiteFact[], extra: ReadonlySet<ReviewReason>): InspectResult['identity'] {
  const own = facts.filter((f) => !f.subsidiary);
  const reasons = new Set<ReviewReason>(extra);
  const names = own.filter((f) => f.field === 'registered_name');
  if (!names.length) reasons.add('no_registered_name');
  else {
    if (new Set(names.map((f) => f.normalized)).size > 1) reasons.add('several_names');
    // The approved name must be the registered name or a trading name the site states.
    const approvedIsBrand = nameWords(company.name).join('') === normName(company.name);
    const matchesLegal = names.some((f) => compareNames(company.name, f.value) === 'same' ||
      (approvedIsBrand && compareNames(company.name, f.value) === 'legal_form_differs'));
    const matchesBrand = approvedIsBrand && own.some((f) => f.field === 'trading_name' && normName(company.name) === f.normalized);
    if (!matchesLegal && !matchesBrand) reasons.add('name_mismatch');
  }
  const stated = new Set(own.filter((f) => f.country && (f.field === 'registration_number' || f.field === 'vat_number' || f.field === 'address')).map((f) => f.country!));
  if (stated.size > 1) reasons.add('several_countries');
  if (company.country && stated.size && !stated.has(company.country.toUpperCase())) reasons.add('country_mismatch');
  return { status: reasons.size ? 'needs_review' : 'consistent', reasons: [...reasons] };
}

const aborted = (signal: AbortSignal) =>
  new Promise<OpenResult>((resolve) => {
    if (signal.aborted) resolve({ status: 'unavailable' });
    else signal.addEventListener('abort', () => resolve({ status: 'unavailable' }), { once: true });
  });

export async function inspectCompanyWebsite(o: {
  company: ApprovedCompany;
  /** The rest of the owner's list, to spot a domain approved twice. */
  others?: readonly ApprovedCompany[];
  /** First address; defaults to the first approved domain. */
  startUrl?: string;
  policy: SitePolicy;
  budget?: Partial<InspectBudget>;
  /** Records of an earlier run. */
  previous?: readonly PageRecord[];
  ports: InspectPorts;
  signal?: AbortSignal;
}): Promise<InspectResult> {
  const { company, policy, ports } = o;
  const others = o.others ?? [];
  const budget = { ...DEFAULT_BUDGET, ...o.budget };
  const started = ports.now();
  const facts: WebsiteFact[] = [];
  const pages: PageOutcome[] = [];
  const records: PageRecord[] = [];
  const review = new Set<ReviewReason>();
  const withheld = { personalEmail: 0, foreignEmail: 0, mobilePhone: 0 };
  let requests = 0;
  let stopped: StopReason = 'done';
  let queue: { kind: PageKind; url: string }[] = [{ kind: 'home', url: o.startUrl ?? `https://${company.domains[0] ?? ''}/` }];
  const result = (): InspectResult => ({ companyId: company.id, identity: identityOf(company, facts, review), fields: summarize(facts), pages, records, withheld, stopped, notOpened: queue, requests, ms: ports.now() - started });

  if (!policy.allowed) {
    stopped = 'not_allowed';
    return result();
  }

  // One signal for the owner's cancel and the time budget, so a page that hangs cannot outlive either.
  const ctl = new AbortController();
  const cancel = () => ctl.abort();
  if (o.signal?.aborted) cancel();
  o.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, budget.maxMs);
  const halted = (): StopReason | undefined => (o.signal?.aborted ? 'cancelled' : ctl.signal.aborted || ports.now() - started >= budget.maxMs ? 'time_budget' : undefined);

  const readUrls = new Set<string>();
  const take = (r: PageRecord) => {
    records.push(r);
    facts.push(...r.facts);
    readUrls.add(r.url);
    if (r.canonicalReview) review.add(r.canonicalReview === 'ambiguous_domain' ? 'ambiguous_domain' : 'canonical_unapproved');
    if (r.kind === 'home') queue = r.next.filter((p) => p.url !== r.url);
  };

  try {
    while (queue.length) {
      const halt = halted();
      if (halt) {
        stopped = halt;
        break;
      }
      const page = queue[0]!;
      const check = checkAddress(page.url, company, others);
      if (!check.ok) {
        queue.shift();
        pages.push({ ...page, status: 'refused', reason: check.reason, ...(check.host && { host: check.host }) });
        if (check.reason === 'ambiguous_domain') review.add('ambiguous_domain');
        if (page.kind === 'home') stopped = 'start_refused';
        continue;
      }
      const path = new URL(check.url).pathname;
      if (policy.disallowedPaths?.some((p) => p && path.startsWith(p))) {
        queue.shift();
        pages.push({ ...page, status: 'disallowed' });
        continue;
      }
      const had = o.previous?.find((r) => r.kind === page.kind && r.requestedUrl === check.url);
      // The address is checked again: approval may have changed since the record was made.
      if (had && ports.now() - Date.parse(had.checkedAt) < budget.freshForMs && checkAddress(had.url, company, others).ok) {
        queue.shift();
        pages.push({ ...page, status: 'reused' });
        take(had);
        continue;
      }
      if (requests >= budget.maxPages) {
        stopped = 'page_budget';
        break;
      }
      if (requests && policy.minDelayMs) {
        await ports.sleep(policy.minDelayMs, ctl.signal).catch(() => undefined);
        const late = halted();
        if (late) {
          stopped = late;
          break;
        }
      }
      requests++;
      let r: OpenResult;
      try {
        // Raced, so a page that ignores the signal cannot outlive the budget.
        r = await Promise.race([ports.open(check.url, ctl.signal), aborted(ctl.signal)]);
      } catch {
        r = { status: 'unavailable' };
      }
      const late = halted();
      if (late && r.status !== 'ok') {
        stopped = late;
        break;
      }
      queue.shift();
      if (r.status !== 'ok') {
        pages.push({ ...page, status: r.status });
        // The site said no, or needs a person: no further page is tried.
        if (r.status === 'denied' || r.status === 'challenge' || r.status === 'login') {
          stopped = r.status;
          break;
        }
        continue;
      }
      const landed = checkAddress(r.url, company, others);
      if (!landed.ok) {
        pages.push({ ...page, status: 'refused', reason: landed.reason, ...(landed.host && { host: landed.host }) });
        if (landed.reason === 'login') {
          stopped = 'login';
          break;
        }
        if (landed.reason === 'ambiguous_domain') review.add('ambiguous_domain');
        else if (landed.reason !== 'download') review.add('redirect_to_unapproved');
        continue;
      }
      if (readUrls.has(landed.url)) {
        // Two links, one page: its facts are taken once.
        pages.push({ ...page, status: 'read', changed: false });
        records.push({ kind: page.kind, requestedUrl: check.url, url: landed.url, checkedAt: new Date(ports.now()).toISOString(), contentKey: contentKey(r.capture), facts: [], next: [] });
        continue;
      }
      const checkedAt = new Date(ports.now()).toISOString();
      const domains = [...company.domains, ...(company.subsidiaries ?? []).map((s) => s.domain)];
      const x = extractFacts({ ...r.capture, url: landed.url }, { page: page.kind, domains, observedAt: checkedAt, ...(landed.subsidiary && { subsidiary: landed.subsidiary }) });
      for (const k of ['personalEmail', 'foreignEmail', 'mobilePhone'] as const) withheld[k] += x.withheld[k];
      const canonical = r.capture.canonical ? checkAddress(r.capture.canonical, company, others) : undefined;
      const key = contentKey(r.capture);
      pages.push({ ...page, status: 'read', changed: had?.contentKey !== key });
      take({
        kind: page.kind,
        requestedUrl: check.url,
        url: landed.url,
        checkedAt,
        contentKey: key,
        facts: x.facts,
        next: page.kind === 'home' ? planPages(r.capture, company, others) : [],
        ...(canonical && !canonical.ok && canonical.reason !== 'login' && canonical.reason !== 'download' && { canonicalReview: canonical.reason }),
      });
    }
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener('abort', cancel);
  }
  return result();
}
