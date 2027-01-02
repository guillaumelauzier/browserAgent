/**
 * Asks approved registers about one company and joins only what is verified
 * (#368). Register, jurisdiction and number must equal the company's own, and
 * the names must be compatible. Everything else becomes a candidate that a
 * person decides on (./queue.ts). Nothing here judges a company.
 */
import { registrationKey, valuesAgree } from '../compare';
import { ownObservations, recordRegistration } from '../status';
import type { BusinessField, BusinessRecord, FieldValues, LookupOutcome, Observation, Registration } from '../types';
import { validateBusinessRecord, type BusinessValidationOptions } from '../validate';
import { compareNames } from './names';
import { candidateDecision, type Decision } from './queue';
import { RegistryError, type RegistryAdapter, type RegistryEntry, type RegistryQuery, type RegistryReply } from './source';

export type CandidateSignal =
  | 'number_matches'
  | 'number_differs'
  | 'name_matches'
  | 'name_similar'
  | 'former_name_matches'
  | 'names_differ'
  /** The record states no name to compare with. */
  | 'name_unknown'
  | 'jurisdiction_differs'
  /** The register has several entries under this number. */
  | 'duplicate_number';

/** A register entry that might be this company. It is not part of the record. */
export interface Candidate {
  id: string;
  checkId: string;
  entry: RegistryEntry;
  signals: CandidateSignal[];
}

/** One question to one register. Gives version and retrieval time for each observation it added. */
export interface RegistryCheck {
  id: string;
  authority: string;
  jurisdiction: string;
  /** When we asked. */
  retrievedAt: number;
  outcome: 'joined' | 'candidates' | 'entry_rejected' | LookupOutcome;
  sourceVersion?: string;
  publisherUrl?: string;
  /** The date the register data describes. */
  asOf?: number;
  observationIds: string[];
  /** What the source gave that could not be read. */
  notes: string[];
}

export interface CheckLedger {
  checks: RegistryCheck[];
  candidates: Candidate[];
  /** Append-only. */
  decisions: Decision[];
}
export const emptyLedger = (): CheckLedger => ({ checks: [], candidates: [], decisions: [] });

export interface CheckOptions extends BusinessValidationOptions {
  adapters: readonly RegistryAdapter[];
  newId(prefix: string): string;
  /** Default: paid sources are not asked. */
  allowPaid?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export const REGISTRY_TIMEOUT_MS = 20_000;
/** What a register is asked about, also when it gives no answer. */
const ASKED: BusinessField[] = ['legalName', 'registration', 'registrationStatus'];

export async function checkRegistries(record: BusinessRecord, ledger: CheckLedger, o: CheckOptions): Promise<{ record: BusinessRecord; ledger: CheckLedger }> {
  const next = { record: structuredClone(record), ledger: structuredClone(ledger) };
  const own = recordRegistration(record, o.now);
  const claims = own ? [own] : ownObservations(record, 'registration', o.now).map((x) => x.value);
  const names = [...ownObservations(record, 'legalName', o.now), ...ownObservations(record, 'tradingNames', o.now)].filter((x) => x.sourceType !== 'registry').map((x) => x.value);

  const usable = o.adapters.filter(({ source }) => (o.allowPaid || !source.paid) && source.approval.at <= o.now && !!source.approval.role);
  const fits = ({ source }: RegistryAdapter) => !own || registrationKey({ ...own, authority: source.authority, jurisdiction: source.jurisdiction }) === registrationKey(own);
  const asked = usable.filter(fits);
  if (!asked.length) {
    // Only a register that would answer is a source. Say so instead of leaving the field silently empty.
    failed(next, own?.authority ?? 'none', own?.jurisdiction ?? 'none', 'not_offered', o);
    return next;
  }

  const queries: RegistryQuery[] = own ? [{ number: own.number }] : [...new Set(claims.map((c) => c.number))].map((number) => ({ number }));
  if (!own) queries.push(...[...new Set(names)].map((name) => ({ name })));

  for (const adapter of asked) {
    if (o.signal?.aborted) break;
    await askOne(next, adapter, queries, own, names, o);
  }
  return next;
}

type State = { record: BusinessRecord; ledger: CheckLedger };

function failed(s: State, authority: string, jurisdiction: string, outcome: LookupOutcome, o: CheckOptions, reply?: RegistryReply): void {
  s.ledger.checks.push({ id: o.newId('check'), authority, jurisdiction, retrievedAt: o.now, outcome, observationIds: [], notes: [], ...version(reply) });
  s.record.failedLookups.push({ id: o.newId('miss'), fields: [...ASKED], sourceType: 'registry', at: o.now, outcome });
}
const version = (r: RegistryReply | undefined) => (r ? { sourceVersion: r.sourceVersion, asOf: r.asOf } : {});

async function askOne(s: State, adapter: RegistryAdapter, queries: RegistryQuery[], own: Registration | undefined, names: string[], o: CheckOptions): Promise<void> {
  const { authority, jurisdiction } = adapter.source;
  let reply: RegistryReply | undefined;
  let inconsistent = false;
  const entries = new Map<string, RegistryEntry>();
  const ask = async (q: RegistryQuery) => {
    const received = await withTimeout((signal) => adapter.find(q, signal), o);
    if (reply && (received.sourceVersion !== reply.sourceVersion || received.asOf !== reply.asOf)) inconsistent = true;
    reply = received;
    for (const e of reply.entries) {
      const key = `${registrationKey(e.registration)}|${e.locator}`;
      const existing = entries.get(key);
      if (existing && JSON.stringify(existing) !== JSON.stringify(e)) inconsistent = true;
      entries.set(key, e);
    }
  };
  try {
    for (const q of queries) await ask(q);
    if (own && !entries.size) {
      // Perhaps the number is mistyped. An entry found by name is only ever a candidate.
      failed(s, authority, jurisdiction, 'no_result', o, reply);
      for (const name of new Set(names)) await ask({ name });
      if (!entries.size) return;
    }
  } catch (e) {
    if (o.signal?.aborted) return;
    return failed(s, authority, jurisdiction, e instanceof RegistryError ? e.outcome : 'unreachable', o);
  }
  if (!reply) return failed(s, authority, jurisdiction, 'no_result', o);
  const found = [...entries.values()];
  if (!found.length) return failed(s, authority, jurisdiction, 'no_result', o, reply);

  const check: RegistryCheck = { id: o.newId('check'), authority, jurisdiction, retrievedAt: o.now, outcome: 'candidates', observationIds: [], notes: [], ...version(reply), ...(adapter.source.publisherUrl && { publisherUrl: adapter.source.publisherUrl }) };
  s.ledger.checks.push(check);
  // A register speaks only for itself, and only about the past.
  const validEntry = (entry: RegistryEntry, sourceReply: RegistryReply): boolean => {
    if (entry.registration.authority !== authority || entry.registration.jurisdiction !== jurisdiction) return false;
    const probe: BusinessRecord = { schemaVersion: 1, id: 'probe', fields: { officialDomain: s.record.fields.officialDomain ?? [] }, failedLookups: [], kyb: { status: 'not_started' }, individualChecks: [] };
    let nextId = 0;
    return !!join(probe, entry, sourceReply, adapter, { ...o, newId: () => `probe-${++nextId}` });
  };
  const sound = !inconsistent && !!reply.sourceVersion && reply.asOf > 0 && reply.asOf <= o.now && found.every((e) => validEntry(e, reply!));
  if (!sound) return void (check.outcome = 'entry_rejected');

  check.notes = [...new Set(found.flatMap((e) => e.notes))].filter((note) => /^[a-z_]{1,60}$/.test(note));
  const ownKey = registrationKey(own);
  for (const entry of found) {
    const key = registrationKey(entry.registration);
    const twin = found.some((e) => e !== entry && registrationKey(e.registration) === key);
    const signals = compareEntry(s.record, entry, names, o.now);
    if (twin) signals.push('duplicate_number');
    const decided = candidateDecision(s.ledger, entry);
    if (decided === 'different_entity') continue;
    const verified = (signals.includes('name_matches') || signals.includes('former_name_matches')) && !signals.includes('jurisdiction_differs');
    if (ownKey && key === ownKey && !twin && (verified || decided === 'same_entity')) {
      const joined = join(s.record, entry, reply, adapter, o);
      if (!joined) {
        check.outcome = 'entry_rejected';
        continue;
      }
      s.record = joined.record;
      check.observationIds.push(...joined.ids);
      check.outcome = 'joined';
      if (!decided) s.ledger.candidates = s.ledger.candidates.filter((c) => registrationKey(c.entry.registration) !== key);
    } else {
      // Asking again replaces the earlier copy of the same entry.
      s.ledger.candidates = s.ledger.candidates.filter((c) => registrationKey(c.entry.registration) !== key || c.checkId === check.id);
      s.ledger.candidates.push({ id: o.newId('cand'), checkId: check.id, entry, signals });
    }
  }
}

function compareEntry(record: BusinessRecord, entry: RegistryEntry, names: string[], now: number): CandidateSignal[] {
  const signals: CandidateSignal[] = [];
  const claims = ownObservations(record, 'registration', now).map((x) => x.value);
  const asEntry = (number: string) => registrationKey({ ...entry.registration, number });
  if (claims.length) signals.push(claims.some((c) => asEntry(c.number) === registrationKey(entry.registration)) ? 'number_matches' : 'number_differs');

  const current = names.map((n) => compareNames(n, entry.legalName));
  if (!names.length) signals.push('name_unknown');
  else if (current.includes('same')) signals.push('name_matches');
  else if (names.some((n) => entry.formerNames.some((f) => compareNames(n, f.name) === 'same'))) signals.push('former_name_matches');
  else signals.push(current.some((c) => c !== 'different') ? 'name_similar' : 'names_differ');

  // Country level: a claim may name a subdivision that the register does not, or the reverse.
  const places = claims.flatMap((c) => (c.jurisdiction ? [c.jurisdiction] : []));
  const stated = places.length ? places : ownObservations(record, 'country', now).filter((x) => x.sourceType !== 'registry').map((x) => x.value);
  if (stated.some((p) => p.slice(0, 2).toUpperCase() !== entry.registration.jurisdiction.slice(0, 2)) || (entry.country && entry.country !== entry.registration.jurisdiction.slice(0, 2))) signals.push('jurisdiction_differs');
  return signals;
}

/** Adds the entry's fields to the record, or nothing at all when any of them is not allowed there. */
function join(record: BusinessRecord, entry: RegistryEntry, reply: RegistryReply, adapter: RegistryAdapter, o: CheckOptions): { record: BusinessRecord; ids: string[] } | undefined {
  const next = structuredClone(record);
  const ids: string[] = [];
  const add = <F extends BusinessField>(field: F, value: FieldValues[F]) => {
    const list = (next.fields[field] ??= []) as Observation<FieldValues[F]>[];
    const url = entry.url ?? adapter.source.publisherUrl;
    const previous = list.find((obs) => obs.observedAt === reply.asOf && obs.locator === entry.locator && obs.url === url && registrationKey(obs.registryEntry) === registrationKey(entry.registration) && valuesAgree(field, obs.value, value));
    if (previous) { ids.push(previous.id); return; }
    const id = o.newId('obs');
    list.push({
      id,
      value,
      sourceType: 'registry',
      registryEntry: { ...entry.registration },
      ...(url && { url }),
      locator: entry.locator,
      observedAt: reply.asOf,
      retrievedAt: o.now,
      method: adapter.source.access === 'official_extract' ? 'official_extract' : 'registry_lookup',
      confidence: 'high',
    });
    ids.push(id);
  };
  add('registration', { ...entry.registration });
  add('legalName', entry.legalName);
  if (entry.status) add('registrationStatus', { ...entry.status });
  if (entry.country) add('country', entry.country);
  for (const f of entry.formerNames) add('formerNames', { ...f });
  const valid = validateBusinessRecord(next, o);
  return valid.ok ? { record: valid.record, ids } : undefined;
}

async function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>, o: CheckOptions): Promise<T> {
  const c = new AbortController();
  const stop = () => c.abort();
  o.signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, o.timeoutMs ?? REGISTRY_TIMEOUT_MS);
  try {
    // The race ends the wait even when an adapter ignores its signal.
    return await Promise.race([run(c.signal), new Promise<never>((_, reject) => c.signal.addEventListener('abort', () => reject(new RegistryError('unreachable', 'No answer in time.')), { once: true }))]);
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener('abort', stop);
  }
}
