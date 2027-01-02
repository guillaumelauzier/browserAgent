/**
 * CRM service (#70): composes the review queue, manual capture, ICP
 * segmentation and Sheets sync over the local store. Used by the background
 * routes; the side panel only renders what this returns.
 */
import { hashKeys, lift, newSuppression, suppress } from './connections/suppression';
import { mapDistributionContacts, parseDestinations, planProjects, type Candidate, type DestinationSpec, type ProjectAccess } from './distribution';
import { collectSelected, ReadProgress, type ProfileReader, type Selection } from './selectedReview';
import { accountBindingStatus, type AccountBindingStatus } from '../integrations/google-sheets/googleAccount';
import { toCsv } from '../integrations/table/csv';
import type { AuditEntry } from '../shared/types/messages';
import { AgentError } from '../shared/types/results';
import { clampRetention, expireCaptureHistory, purgeExpired, reviseCapture, validateCapture, type CaptureInput, type ContactCapture, type FieldError } from './capture';
import type { IcpTaxonomy } from './icp';
import { assessContact, currentRuleVersion, evidenceOf, isFitStatus, subjectOf, validateIcpSettings, describeFit, type ContactFit, type ContactInputs } from './projectIcp';
import type { FitStatus } from './fitRules';
import { identityKeys } from './identity';
import { rowHash, sheetBindingKey, type FieldApproval } from './plan';
import { assertCrmApiUrl } from './guard';
import { contactRef } from './redact';
import { currentOutcome, importReviewQueue, queueCounts, recordOutcome, reopenItem, skipItem, statusText, type QueueImportIssue, type ReviewItem } from './reviewQueue';
import { describeSchemaProblem, lastColumn, resolveSchema, validateSchema, type CrmSchema } from './schema';
import { expireJobs, hasOpenIntent, scrubJobs, type CrmConfig, type CrmState, type CrmStore } from './store';
import { CrmSyncEngine, MAX_DATA_ROWS, type ContactProposal, type CrmAuditEvent, type CrmJobRepo, type SyncJob } from './sync';
import type { CrmSheetRef, CrmSheetsTransport, CrmWorkbook, RowSpan } from './transport';
import { createWorksheet, reconcileWorksheet, type WorksheetDeps, type WorksheetIntent } from './worksheet';
import { CONTACT_FIELDS, ICP_INPUT_FIELDS, REVIEW_OUTCOMES, type CrmColumnKey, type ReviewOutcome, type ReviewStatus } from './types';

export interface CrmServiceDeps {
  store: CrmStore;
  transport: (ref: CrmSheetRef) => CrmSheetsTransport;
  /** Spreadsheet-level access for creating a worksheet. */
  workbook?: (spreadsheetId: string) => CrmWorkbook;
  now?: () => number;
  newId: () => string;
  audit?: (entry: AuditEntry) => Promise<void>;
  /**
   * Base URL of the Sheets API the CRM transport talks to. Checked with the
   * LinkedIn manual-only guard (`assertCrmApiUrl`) when the service is built:
   * any other host (LinkedIn above all) disables every CRM network call.
   */
  sheetsEndpoint?: string;
  /** Extra hosts accepted as the Sheets API (the local e2e mock only). */
  extraApiHosts?: readonly string[];
  /**
   * The opaque ID of the connected Google account (#5 item 9), undefined when
   * unknown. `signIn`: a silent (never interactive) sign-in may be tried
   * first, so the account is checked before any request is sent. Without
   * this dependency the account is always unknown and nothing is gated.
   */
  account?: (signIn: boolean) => Promise<string | undefined>;
  /** Contact data held by the connections import (#358): deletion, retention and worksheet switches reach it too. */
  imports?: ImportedData;
}

export interface ImportedData {
  hasOpenWrite(): Promise<boolean>;
  forget(keys: readonly string[], hashes: readonly string[]): Promise<void>;
  expire(now: number, days: number): Promise<void>;
  discard(now: number): Promise<void>;
  wipe(): Promise<void>;
}

export interface CrmView {
  /** Opaque binding for selections made from this view. */
  selectionKey?: string;
  config: Omit<CrmConfig, 'sheet'> & { sheet?: { sheetTitle: string; spreadsheetTitle?: string } };
  queue: (ReviewItem & { statusText: string; hasCapture: boolean })[];
  counts: Record<ReviewStatus, number>;
  captures: ContactCapture[];
  jobs: SyncJob[];
  /**
   * How the CRM configuration relates to the connected Google account (no
   * e-mail, no ID). `mismatch` and `unbound`: CRM sync is paused until the
   * owner confirms with `crmBindAccount`.
   */
  account?: { status: AccountBindingStatus };
}

export type ReviewAction = ReviewOutcome | 'skip' | 'reopen';

export interface ConfigPatch {
  sheet?: CrmSheetRef & { spreadsheetTitle?: string };
  schema?: CrmSchema;
  retentionDays?: number;
  taxonomy?: IcpTaxonomy;
  batchRows?: number;
  /** An empty list removes the saved project worksheets. */
  destinations?: DestinationSpec[];
}

/** Sync runs in progress in this worker (their engine saves the job between batches). */
const activeRuns = new Set<string>();

/** Binding states in which no CRM request may reach Google. */
const HELD: ReadonlySet<AccountBindingStatus> = new Set(['mismatch', 'unbound']);

/** The fixed, e-mail-free refusal for a held account binding. */
export function accountHoldError(status: AccountBindingStatus): AgentError {
  return status === 'mismatch'
    ? new AgentError('INVALID_STATE', 'CRM sync is paused: the connected Google account is not the one this CRM is set up for. Reconnect the original account, or confirm in the CRM tab to use the connected account.', false, { kind: 'account_mismatch' })
    : new AgentError('INVALID_STATE', 'CRM sync is paused until you confirm the connected Google account for this CRM (CRM tab).', false, { kind: 'account_unconfirmed' });
}

const sameSheet = (a: CrmSheetRef | undefined, b: CrmSheetRef) => !!a && a.spreadsheetId === b.spreadsheetId && a.sheetId === b.sheetId;

/**
 * Retention (#75, #76 bug A): drops expired captures and every value derived
 * from them (job plans, new-row plans, write intents, ICP inputs), ICP inputs
 * and reviewed fits of contacts no longer queued, reviewed fits and jobs older
 * than the retention period.
 * Returns the number of captures purged, or -1 when nothing changed.
 */
function applyRetention(s: CrmState, now: number): number {
  const { kept, purged } = purgeExpired(s.captures, now);
  const captures = kept.map((capture) => expireCaptureHistory(capture, now, s.config.retention.days));
  const ids = new Set(purged.map((c) => c.contactId));
  const queued = new Set(s.queue.map((q) => q.id));
  const staleInputs = Object.keys(s.inputs).filter((id) => ids.has(id) || !queued.has(id));
  const jobs = expireJobs(scrubJobs(s.jobs, ids), now, s.config.retention.days);
  const assessments = s.assessments.filter((a) => queued.has(a.contactId) && a.reviewedAt + s.config.retention.days * 86_400_000 > now);
  if (!purged.length && !staleInputs.length && jobs.length === s.jobs.length && assessments.length === s.assessments.length &&
      captures.every((capture, i) => capture === kept[i])) return -1;
  s.assessments = assessments;
  s.captures = captures;
  for (const id of staleInputs) delete s.inputs[id];
  s.jobs = jobs;
  return purged.length;
}

/**
 * Moves everything kept under a contact's old ID to its new one (#76, P4):
 * a row that gained a CRM ID changes the contact from `li:<slug>` to
 * `crm:<id>`. Captures, formatting ownership and stored jobs follow it, so
 * nothing is orphaned (still exported, never proposed, colour never cleared).
 * A capture already saved under the new ID wins over the old one.
 */
export function migrateContactIds(s: CrmState, remap: ReadonlyMap<string, string>): void {
  const to = (id: string) => remap.get(id) ?? id;
  const taken = new Set(s.captures.filter((c) => !remap.has(c.contactId)).map((c) => c.contactId));
  s.captures = s.captures.filter((c) => !remap.has(c.contactId) || !taken.has(to(c.contactId))).map((c) => (remap.has(c.contactId) ? { ...c, contactId: to(c.contactId) } : c));
  const reviewed = new Set(s.assessments.filter((a) => !remap.has(a.contactId)).map((a) => `${a.contactId} ${a.projectId}`));
  s.assessments = s.assessments.filter((a) => !remap.has(a.contactId) || !reviewed.has(`${to(a.contactId)} ${a.projectId}`)).map((a) => ({ ...a, contactId: to(a.contactId) }));
  s.owned = s.owned.map((o) => (remap.has(o.contactId) ? { ...o, contactId: to(o.contactId) } : o));
  s.jobs = s.jobs.map((j) => ({
    ...j,
    ...(j.distribution && { distribution: mapDistributionContacts(j.distribution, to) }),
    plans: j.plans.map((p) => ({ ...p, contactId: to(p.contactId), formatPreview: p.formatPreview.map((f) => ({ ...f, contactId: to(f.contactId) })) })),
    issues: j.issues.map((i) => ({ ...i, contactId: to(i.contactId) })),
    approvals: j.approvals.map((a) => ({ ...a, contactId: to(a.contactId) })),
    results: j.results.map((r) => ({ ...r, contactId: to(r.contactId) })),
    intents: j.intents.map((i) => ({ ...i, rows: i.rows.map((r) => ({ ...r, contactId: to(r.contactId) })), ...(i.formats && { formats: i.formats.map((f) => ({ ...f, contactId: to(f.contactId) })) }) })),
    ...(j.appends && { appends: j.appends.map((a) => ({ ...a, contactId: to(a.contactId) })) }),
    ...(j.approvedAppends && { approvedAppends: j.approvedAppends.map(to) }),
  }));
}

export class CrmService {
  private readonly now: () => number;
  /** Cards read before a selected review stopped (memory only). */
  private readonly progress = new ReadProgress();
  /** Set when the configured endpoint fails the CRM network guard: every network call is refused. */
  private readonly endpointBlocked?: AgentError;

  constructor(private readonly d: CrmServiceDeps) {
    this.now = d.now ?? (() => Date.now());
    if (d.sheetsEndpoint !== undefined) {
      try {
        assertCrmApiUrl(d.sheetsEndpoint, d.extraApiHosts);
      } catch (e) {
        this.endpointBlocked = e instanceof AgentError ? e : new AgentError('POLICY_BLOCKED', 'The CRM only talks to the Google Sheets API.', false);
      }
    }
  }

  private guardNetwork(): void {
    if (this.endpointBlocked) throw this.endpointBlocked;
  }

  /**
   * The same endpoint guard for the reads the background routes make
   * themselves (worksheet list and header row): refused when the configured
   * endpoint failed the CRM network guard.
   */
  assertNetworkAllowed(): void {
    this.guardNetwork();
  }

  /** The binding of `config` to the connected account. `signIn`: see `CrmServiceDeps.account`. */
  private async binding(config: CrmConfig, signIn: boolean): Promise<{ status: AccountBindingStatus; current?: string }> {
    const current = this.d.account ? await this.d.account(signIn).catch(() => undefined) : undefined;
    return { status: accountBindingStatus(config.accountId, current, !!config.sheet), ...(current && { current }) };
  }

  /**
   * Account isolation (#5 item 9): refuses any CRM request to Google while
   * another Google account is connected than the one the CRM is bound to, or
   * while a configuration saved before binding existed is not yet confirmed.
   * An unknown account (identity access not granted) is not held.
   */
  async assertAccountAllowed(): Promise<void> {
    const { status } = await this.binding((await this.d.store.load()).config, true);
    if (HELD.has(status)) throw accountHoldError(status);
  }

  /**
   * The transport, checked again before every call: a token renewed during a
   * long sync could belong to another account. A held binding stops the
   * sync before the next request is sent.
   */
  private guarded(t: CrmSheetsTransport, check: () => Promise<void> = () => this.assertAccountAllowed()): CrmSheetsTransport {
    return {
      sheetId: t.sheetId,
      readRows: async (from, to, last) => (await check(), t.readRows(from, to, last)),
      ...(t.readRowSets && { readRowSets: async (spans: readonly RowSpan[], last: number) => (await check(), t.readRowSets!(spans, last)) }),
      writeValues: async (cells) => (await check(), t.writeValues(cells)),
      format: async (requests) => (await check(), t.format(requests)),
      ...(t.ensureRows && { ensureRows: async (lastRow: number) => (await check(), t.ensureRows!(lastRow)) }),
    };
  }

  /**
   * Called after Google is connected (or reconnected). When the connected
   * account is not the CRM's, a running sync is asked to pause before its
   * next batch (the guarded transport refuses the batch anyway). Returns the
   * binding status; never sends anything to Google.
   */
  async checkAccount(): Promise<AccountBindingStatus> {
    const s = await this.d.store.load();
    const { status } = await this.binding(s.config, false);
    if (HELD.has(status) && s.config.sheet) {
      const engine = this.engine(s, this.guarded(this.d.transport(s.config.sheet)));
      for (const job of s.jobs.filter((j) => j.status === 'running' || j.status === 'ready')) await engine.pause(job.id).catch(() => undefined);
    }
    return status;
  }

  /**
   * The owner confirms that the connected Google account may use this CRM
   * configuration (#5 item 9): a legacy configuration is bound, or the
   * binding moves to the connected account. On a move, sync jobs prepared
   * under the other account are discarded (approvals are not carried over);
   * refused while a write of the other account is unconfirmed.
   */
  async bindAccount(): Promise<CrmView> {
    this.assertNoActiveRun('change the Google account');
    this.progress.clear();
    const s = await this.d.store.load();
    const { status, current } = await this.binding(s.config, true);
    if (!current) throw new AgentError('INVALID_STATE', 'The connected Google account is not known. Connect Google and allow the e-mail address on the consent screen, then try again.', false, { kind: 'account_unknown' });
    if (status === 'mismatch' && (await this.openWrite(s))) {
      throw new AgentError('INVALID_STATE', 'A write made with the other Google account is unconfirmed. Reconnect that account and check the sheet (reconcile) first, or delete all CRM data.', false, { kind: 'account_mismatch' });
    }
    if (status === 'mismatch') await this.d.imports?.discard(this.now());
    await this.d.store.update((st) => {
      if (status === 'mismatch') st.jobs = [];
      st.config.accountId = current;
    });
    return this.view();
  }

  /**
   * Loads state and applies retention. Skipped while a sync runs: its engine
   * saves the job between batches and would put purged values back.
   */
  private async state(exclusiveId?: string): Promise<CrmState> {
    const canExpire = () => !activeRuns.size || (activeRuns.size === 1 && !!exclusiveId && activeRuns.has(exclusiveId));
    const s = canExpire() ? await this.d.store.update((draft) => {
      if (!canExpire() || applyRetention(draft, this.now()) < 0) return false;
    }) : await this.d.store.load();
    // The page still opens when the import's own database cannot; expiry is tried again on the next load.
    if (!activeRuns.size) await this.d.imports?.expire(this.now(), s.config.retention.days).catch(() => undefined);
    return s;
  }

  /** A write of a sync or of the connections import may still be in flight. */
  private async openWrite(s: CrmState): Promise<boolean> {
    return s.jobs.some(hasOpenIntent) || ((await this.d.imports?.hasOpenWrite()) ?? false);
  }

  /** Refuses while a sync is running in this worker. */
  private assertNoActiveRun(what: string): void {
    if (activeRuns.size) throw new AgentError('INVALID_STATE', `A sync is running. Pause it first, then ${what}.`, false);
  }

  /** `assertNoActiveRun` for the connections import (#358). */
  assertIdle(what: string): void {
    this.assertNoActiveRun(what);
  }

  /** Runs `fn` as the one active sync of this worker (#358): no other sync, deletion or worksheet switch meanwhile. */
  async exclusive<T>(id: string, what: string, fn: () => Promise<T>): Promise<T> {
    this.assertNoActiveRun(what);
    activeRuns.add(id);
    try {
      return await fn();
    } finally {
      activeRuns.delete(id);
    }
  }

  /** What the connections import works with (#358): the same endpoint guard, account check, transport, colour records and audit as every sync. */
  async importSession(): Promise<{ state: CrmState; transport: CrmSheetsTransport; colours: Pick<CrmJobRepo, 'getOwned' | 'putOwned'>; audit: (e: CrmAuditEvent) => Promise<void> }> {
    const { s, t } = await this.transport();
    return { state: s, transport: t, colours: this.d.store, audit: (e) => this.audit(e) };
  }

  /** The key for hashing contact identities on this device (#358), made on first use. */
  async hashSecret(): Promise<string> {
    const s = await this.d.store.load();
    if (s.suppressed) return s.suppressed.key;
    return (await this.d.store.update((st) => void (st.suppressed ??= newSuppression()))).suppressed!.key;
  }

  /** Remembers that the owner excluded a contact, or lifts it (#358). Returns the hashes of its identity keys. */
  private async setExcluded(keys: readonly string[], excluded: boolean): Promise<string[]> {
    if (!excluded && !(await this.d.store.load()).suppressed?.hashes.length) return [];
    const hashes = await hashKeys(await this.hashSecret(), keys);
    await this.d.store.update((s) => {
      s.suppressed = (excluded ? suppress : lift)(s.suppressed!, hashes);
    });
    return hashes;
  }

  private async contactKeys(contactId: string): Promise<string[]> {
    const q = (await this.d.store.load()).queue.find((x) => x.id === contactId);
    return [...new Set([contactId, ...identityKeys(q?.crmId, q?.profileUrl)])];
  }

  /**
   * Switching to another worksheet (#76, bug E): the queue, ICP inputs, sync
   * jobs and formatting ownership belong to the previous worksheet and are
   * cleared, so nothing previewed, approved or coloured there can be applied
   * to this one. Refused while a write may still be in flight there.
   * `keepQueue`: a new worksheet created to receive the queued contacts.
   */
  private switchSheet(s: CrmState, next: CrmSheetRef, keepQueue: boolean): void {
    if (!s.config.sheet || sameSheet(s.config.sheet, next)) return;
    if (s.jobs.some(hasOpenIntent)) throw new AgentError('INVALID_STATE', 'A write to the current worksheet is unconfirmed. Check the sheet (reconcile) before switching worksheets.', false);
    if (!keepQueue) {
      s.queue = [];
      s.inputs = {};
      s.assessments = [];
    }
    s.jobs = [];
    s.owned = [];
    // Project worksheets belong to one spreadsheet.
    if (s.config.sheet.spreadsheetId !== next.spreadsheetId) delete s.config.destinations;
  }

  async view(): Promise<CrmView> {
    const s = await this.state();
    const account = this.d.account ? (await this.binding(s.config, false)).status : undefined;
    const has = new Set(s.captures.map((c) => c.contactId));
    const { sheet, ...rest } = s.config;
    return {
      // The spreadsheet ID stays in the background: the panel only needs the titles.
      ...(sheet && { selectionKey: sheetBindingKey(sheet.spreadsheetId, sheet.sheetId) }),
      config: { ...rest, ...(sheet && { sheet: { sheetTitle: sheet.sheetTitle, ...(sheet.spreadsheetTitle && { spreadsheetTitle: sheet.spreadsheetTitle }) } }) },
      queue: s.queue.map((i) => ({ ...i, statusText: statusText(i), hasCapture: has.has(i.id) })),
      counts: queueCounts(s.queue),
      captures: s.captures,
      jobs: s.jobs.map((job) => activeRuns.has(job.id) ? job : CrmSyncEngine.recover(job)),
      ...(account && { account: { status: account } }),
    };
  }

  async configure(patch: ConfigPatch): Promise<CrmView> {
    if (patch.schema) {
      const problems = validateSchema(patch.schema);
      if (problems.length) throw new AgentError('INVALID_ACTION', problems.map(describeSchemaProblem).join(' '), false);
    }
    if (patch.taxonomy) {
      const problems = validateIcpSettings(patch.taxonomy, (await this.d.store.load()).config.taxonomy);
      if (problems.length) throw new AgentError('INVALID_ACTION', problems.map((p) => `${p.segmentId}: ${p.message}`).join(' '), false);
    }
    const destinations = patch.destinations?.length ? parseDestinations(patch.destinations) : undefined;
    if (patch.sheet || patch.schema || patch.taxonomy) this.assertNoActiveRun('switch worksheets');
    if (patch.sheet || patch.schema) this.progress.clear();
    let bindTo: string | undefined;
    if (patch.sheet) {
      const { status, current } = await this.binding((await this.d.store.load()).config, true);
      if (HELD.has(status)) throw accountHoldError(status);
      // A first worksheet chosen while connected binds the CRM to that account.
      if (status === 'none') bindTo = current;
      if (!sameSheet((await this.d.store.load()).config.sheet, patch.sheet) && (await this.d.imports?.hasOpenWrite())) throw new AgentError('INVALID_STATE', 'A write of the connections import is unconfirmed. Check the sheet (reconcile) before switching worksheets.', false);
    }
    await this.d.store.update((s) => {
      if (bindTo) s.config.accountId = bindTo;
      if (patch.sheet) this.switchSheet(s, patch.sheet, false);
      if (patch.sheet) s.config.sheet = { spreadsheetId: patch.sheet.spreadsheetId, sheetId: patch.sheet.sheetId, sheetTitle: patch.sheet.sheetTitle, ...(patch.sheet.spreadsheetTitle && { spreadsheetTitle: patch.sheet.spreadsheetTitle }) };
      if (patch.schema) s.config.schema = patch.schema;
      if (patch.taxonomy) {
        s.config.taxonomy = patch.taxonomy;
        s.assessments = s.assessments.filter((a) => currentRuleVersion(s.config.taxonomy, a.projectId));
      }
      if (patch.retentionDays !== undefined) s.config.retention = clampRetention({ days: patch.retentionDays });
      if (destinations) s.config.destinations = destinations;
      else if (patch.destinations) delete s.config.destinations;
      if (patch.batchRows !== undefined) s.config.batchRows = Math.min(100, Math.max(1, Math.round(patch.batchRows)));
    });
    return this.view();
  }

  /** `gate: false` only for local job changes (pause, discard) that send nothing to Google. */
  private async transport(gate = true, exclusiveId?: string): Promise<{ s: CrmState; t: CrmSheetsTransport }> {
    this.guardNetwork();
    const s = await this.state(exclusiveId);
    if (!s.config.sheet) throw new AgentError('INVALID_STATE', 'Choose the CRM spreadsheet and worksheet first.', false);
    if (gate) await this.assertAccountAllowed();
    return { s, t: this.guarded(this.d.transport(s.config.sheet)) };
  }

  /** Reads the CRM rows (read-only) and refreshes the review queue. */
  async importQueue(): Promise<{ view: CrmView; added: number; kept: number; issues: QueueImportIssue[] }> {
    const { s, t } = await this.transport();
    const schema = s.config.schema;
    const [headerCells] = await t.readRows(schema.headerRow, schema.headerRow, 52);
    const resolved = resolveSchema(schema, (headerCells ?? []).map((c) => c.value));
    if (!resolved.ok) throw new AgentError('INVALID_STATE', resolved.problems.map(describeSchemaProblem).join(' '), false);
    const ix = resolved.indexes;
    if (!ix.profileUrl && !ix.crmId) throw new AgentError('INVALID_STATE', 'Map a profile or CRM ID column.', false);
    const first = schema.headerRow + 1;
    const rows = await t.readRows(first, schema.headerRow + MAX_DATA_ROWS, lastColumn(ix));
    const res = importReviewQueue(rows, { profileUrl: ix.profileUrl ?? 0, ...(ix.crmId && { crmId: ix.crmId }), ...(ix.name && { name: ix.name }) }, s.queue, { firstRow: first, now: this.now() });
    const conflicted = res.issues.filter((issue) => issue.problem === 'identity_conflict');
    if (conflicted.length) {
      throw new AgentError('INVALID_STATE', `Contact identifiers disagree in worksheet row(s) ${conflicted.slice(0, 10).map((issue) => issue.row).join(', ')}. Correct the IDs or profile links and import again. The existing queue was kept.`, false);
    }
    // A running engine saves its own copy of the job and the colour records, and would undo a re-key.
    if (res.remap.size) this.assertNoActiveRun('import again');
    const inputs: Record<string, ContactInputs> = {};
    for (const item of res.items) {
      const cells = rows[item.rowHint - first] ?? [];
      const subject: ContactInputs = {};
      for (const k of ['role', 'company', 'location', ...ICP_INPUT_FIELDS] as const) {
        const col = ix[k];
        const v = col ? (cells[col - 1]?.value ?? '').trim().slice(0, 200) : '';
        if (v) subject[k] = v;
      }
      if (Object.keys(subject).length) inputs[item.id] = subject;
    }
    await this.d.store.update((st) => {
      // ICP inputs are rebuilt above under the current IDs; captures, colour
      // records and stored jobs follow a contact whose ID changed (#76, P4).
      if (res.remap.size) migrateContactIds(st, res.remap);
      st.queue = res.items;
      st.inputs = inputs;
    });
    return { view: await this.view(), added: res.added, kept: res.kept, issues: res.issues };
  }

  async review(contactId: string, action: ReviewAction): Promise<CrmView> {
    if (action !== 'skip' && action !== 'reopen' && !REVIEW_OUTCOMES.includes(action)) throw new AgentError('INVALID_ACTION', 'Unknown review outcome.', false);
    await this.d.store.update((s) => {
      const i = s.queue.findIndex((q) => q.id === contactId);
      if (i < 0) throw new AgentError('NOT_FOUND', 'Contact not in the review queue.', false);
      const item = s.queue[i]!;
      s.queue[i] = action === 'skip' ? skipItem(item, this.now()) : action === 'reopen' ? reopenItem(item, this.now()) : recordOutcome(item, action, this.now());
    });
    await this.setExcluded(await this.contactKeys(contactId), action === 'skip');
    return this.view();
  }

  /** One contact's fit to every ICP segment and project (#339). Local only; carries evidence references, no values. */
  async fits(contactId: string): Promise<ContactFit[]> {
    const s = await this.state();
    if (!s.queue.some((q) => q.id === contactId)) throw new AgentError('NOT_FOUND', 'Contact not in the review queue.', false);
    return this.assess(s, contactId, s.captures.find((c) => c.contactId === contactId)).fits;
  }

  /** Records the owner's own assessment, which the rules never overwrite; `null` goes back to the rules. */
  async reviewFit(contactId: string, projectId: string, status: FitStatus | null): Promise<ContactFit[]> {
    if (status !== null && !isFitStatus(status)) throw new AgentError('INVALID_ACTION', 'Unknown fit assessment.', false);
    await this.d.store.update((s) => {
      if (!s.queue.some((q) => q.id === contactId)) throw new AgentError('NOT_FOUND', 'Contact not in the review queue.', false);
      const ruleVersion = currentRuleVersion(s.config.taxonomy, projectId);
      if (!ruleVersion) throw new AgentError('NOT_FOUND', 'Unknown ICP project.', false);
      s.assessments = s.assessments.filter((a) => a.contactId !== contactId || a.projectId !== projectId);
      if (status) s.assessments.push({ contactId, projectId, status, reviewedAt: this.now(), ruleVersion });
    });
    return this.fits(contactId);
  }

  private assess(s: CrmState, contactId: string, cap: ContactCapture | undefined) {
    const inputs = s.inputs[contactId];
    return assessContact(s.config.taxonomy, subjectOf(inputs, cap?.fields), evidenceOf(inputs, cap?.fields), s.assessments.filter((a) => a.contactId === contactId));
  }

  /** Saves what the owner typed or pasted. Returns field errors instead of saving invalid input. */
  async capture(input: CaptureInput): Promise<{ ok: true; view: CrmView } | { ok: false; errors: FieldError[] }> {
    const s = await this.state();
    if (!s.queue.some((q) => q.id === input.contactId)) throw new AgentError('NOT_FOUND', 'Contact not in the review queue.', false);
    const r = validateCapture(input, { now: this.now(), retention: s.config.retention });
    if (!r.ok) return r;
    // Saving again merges with the earlier capture: a field left blank keeps
    // its saved value; a field sent as null is removed. The new save's
    // provenance and retention apply to the merged record (the owner
    // confirmed it as a whole).
    const cleared = CONTACT_FIELDS.filter((field) => input.fields?.[field] === null);
    await this.d.store.update((st) => {
      if (!st.queue.some((q) => q.id === input.contactId)) throw new AgentError('NOT_FOUND', 'Contact not in the review queue.', false);
      const prev = st.captures.find((c) => c.contactId === input.contactId);
      const capture = reviseCapture(r.capture, prev, cleared);
      st.captures = [...st.captures.filter((c) => c.contactId !== input.contactId), capture];
    });
    return { ok: true, view: await this.view() };
  }

  /** Owner-requested deletion of everything kept locally about one contact. */
  async deleteContact(contactId: string): Promise<CrmView> {
    return this.exclusive('delete-crm-contact', 'delete the contact', async () => {
      // What survives is a keyed hash, so a later import does not bring the contact back (#358).
      const keys = await this.contactKeys(contactId);
      await this.d.imports?.forget(keys, await this.setExcluded(keys, true));
      this.progress.clear();
      await this.d.store.update((s) => {
        s.queue = s.queue.filter((q) => q.id !== contactId);
        s.captures = s.captures.filter((c) => c.contactId !== contactId);
        delete s.inputs[contactId];
        s.assessments = s.assessments.filter((a) => a.contactId !== contactId);
        s.owned = s.owned.filter((o) => o.contactId !== contactId);
        s.jobs = scrubJobs(s.jobs, new Set([contactId]));
      });
      return this.view();
    });
  }

  async purgeExpired(): Promise<{ purged: number; view: CrmView }> {
    this.assertNoActiveRun('purge');
    this.progress.clear();
    let purged = -1;
    await this.d.store.update((s) => {
      this.assertNoActiveRun('purge');
      purged = applyRetention(s, this.now());
      if (purged < 0) return false;
    });
    return { purged: Math.max(0, purged), view: await this.view() };
  }

  /** Deletes all local CRM data (configuration included). */
  async wipe(): Promise<CrmView> {
    // A running engine would save its job (with cell values) back into the wiped state and keep writing.
    this.assertNoActiveRun('delete all CRM data');
    await this.d.imports?.wipe();
    this.progress.clear();
    await this.d.store.wipe();
    return this.view();
  }

  /** Values proposed for each contact with something to write. Pure over state. */
  proposals(s: CrmState): ContactProposal[] {
    const captures = new Map(s.captures.map((c) => [c.contactId, c]));
    const out: ContactProposal[] = [];
    for (const item of s.queue) {
      const cap = captures.get(item.id);
      const outcome = currentOutcome(item);
      if (!cap && !outcome && item.status !== 'skipped') continue;
      const values: Partial<Record<CrmColumnKey, string>> = {};
      if (cap) {
        for (const f of CONTACT_FIELDS) if (cap.fields[f]) values[f] = cap.fields[f];
        values.source = `${cap.provenance.source.replace(/_/g, ' ')} ${cap.provenance.capturedOn}`;
      }
      if (outcome || item.status === 'skipped') values.reviewStatus = statusText(item);
      if (item.verifiedOn && item.status !== 'pending') values.lastVerified = item.verifiedOn;
      if (s.config.taxonomy.segments.length || s.config.taxonomy.projects?.length) {
        const fit = this.assess(s, item.id, cap);
        if (fit.tags.length) values.icpTags = fit.tags.join(', ');
        if (fit.notable) values.icpRationale = fit.rationale;
      }
      const newRow: Partial<Record<CrmColumnKey, string>> = {
        ...(item.crmId && { crmId: item.crmId }),
        ...(item.profileUrl && { profileUrl: item.profileUrl }),
        ...(item.displayName && { name: item.displayName }),
      };
      out.push({ contactId: item.id, keys: identityKeys(item.crmId, item.profileUrl), ...(outcome && { outcome }), values, newRow });
    }
    return out;
  }

  private projectAccess(s: CrmState): ProjectAccess {
    const id = s.config.sheet!.spreadsheetId;
    const workbook = () => {
      const book = this.d.workbook?.(id);
      if (!book?.commitProjects) throw new AgentError('INVALID_STATE', 'Project distribution is unavailable.', false);
      return book;
    };
    return {
      list: async () => (await this.assertAccountAllowed(), workbook().listSheets()),
      open: (sheetTitle, sheetId) => this.guarded(this.d.transport({ spreadsheetId: id, sheetTitle, sheetId })),
      commit: async requests => (await this.assertAccountAllowed(), workbook().commitProjects!(requests)),
    };
  }

  private engine(s: CrmState, t: CrmSheetsTransport): CrmSyncEngine {
    return new CrmSyncEngine({ projects: this.projectAccess(s), repo: this.d.store, transport: t, now: this.now, newId: this.d.newId, batchRows: s.config.batchRows, audit: (e) => this.audit(e), ...(s.config.sheet && { sheet: { spreadsheetId: s.config.sheet.spreadsheetId, sheetId: s.config.sheet.sheetId } }) });
  }

  async previewSelected(selection: Selection, read?: ProfileReader) {
    this.assertNoActiveRun('review selected rows');
    const start = this.now();
    const id = this.d.newId();
    activeRuns.add(id);
    try {
      const { s, t } = await this.transport(true, id);
      if (await this.openWrite(s)) throw new AgentError('INVALID_STATE', 'Check the sheet (reconcile) before previewing more changes.', false);
      // A malformed destination set is refused before any profile opens.
      const wanted = selection.destinations ?? selection.projectTitles;
      const destinations = wanted === undefined ? undefined : parseDestinations(wanted);
      const { proposals, reports, candidates } = await collectSelected(s, t, selection, read, start, this.progress);
      await this.assertAccountAllowed();
      const distribution = destinations && await planProjects(this.projectAccess(s), t.sheetId, destinations, candidates);
      const job = await this.engine(s, t).preview(s.config.schema, proposals, distribution);
      this.progress.clear();
      return { job, reports, elapsedMs: this.now() - start };
    } finally {
      activeRuns.delete(id);
    }
  }

  async preview(): Promise<SyncJob> {
    const id = 'manual-crm-preview';
    return this.exclusive(id, 'preview again', async () => {
      const { s, t } = await this.transport(true, id);
      if (await this.openWrite(s)) throw new AgentError('INVALID_STATE', 'Check the sheet (reconcile) before previewing more changes.', false);
      const proposals = this.proposals(s);
      // The manual and imported-contact path uses the same approval and destination ledger.
      // Only local captures can supply contact details. A blank manual field is not evidence of absence.
      const destinations = s.config.destinations;
      if (!destinations?.length) return this.engine(s, t).preview(s.config.schema, proposals);
      if (!s.config.schema.columns.profileUrl) {
        throw new AgentError('INVALID_STATE', 'Map a profile URL column before distributing contacts to project worksheets.', false);
      }
      const queued = new Map(s.queue.map((item) => [item.id, item]));
      const captured = new Map(s.captures.map((entry) => [entry.contactId, entry]));
      const candidates: Candidate[] = proposals.flatMap((proposal) => {
        const item = queued.get(proposal.contactId);
        if (!item?.profileUrl || item.status === 'skipped' || item.status === 'unavailable') return [];
        const cap = captured.get(item.id);
        const { fits, tags } = this.assess(s, item.id, cap);
        const fields = (['role', 'company', 'location', ...ICP_INPUT_FIELDS] as const).filter((field) => s.config.schema.columns[field]);
        const sourceEvidence = { fields, hash: rowHash(fields.map((field) => s.inputs[item.id]?.[field] ?? '')) };
        return [{
          contactId: item.id, source: item.rowHint, url: item.profileUrl, matches: tags, sourceEvidence,
          holds: fits.filter((f) => f.decidedBy === 'owner' && f.status !== 'match').map((f) => f.label),
          evidence: Object.fromEntries(fits.filter((f) => f.status === 'match').map((f) => [f.label, describeFit(f)])),
          ...(cap?.fields.email && { email: cap.fields.email }),
          ...(cap?.fields.phone && { phone: cap.fields.phone }),
          missing: currentOutcome(item) === 'no_contact_info' ? ['email', 'phone'] : [],
        }];
      });
      const distribution = await planProjects(this.projectAccess(s), t.sheetId, destinations, candidates);
      const unroutable = proposals.flatMap(({ contactId }) => {
        const item = queued.get(contactId);
        return item && !item.profileUrl && item.status !== 'skipped' && item.status !== 'unavailable'
          ? [{ contactId, source: item.rowHint }] : [];
      });
      if (unroutable.length) distribution.unassigned = [...(distribution.unassigned ?? []), ...unroutable];
      return this.engine(s, t).preview(s.config.schema, proposals, distribution);
    });
  }

  /** `append`: contacts whose new row the owner approved (rows not yet in the sheet). */
  async approve(jobId: string, approvals: FieldApproval[], formatting: boolean, append: string[] = []): Promise<SyncJob> {
    return this.exclusive(jobId, 'approve another sync', async () => {
      const { s, t } = await this.transport(true, jobId);
      await this.assertNoOtherIntent(s, jobId);
      return this.engine(s, t).approve(jobId, approvals, { formatting, append });
    });
  }

  /**
   * Creates a new worksheet with the mapped header row in the chosen
   * spreadsheet (the configured one by default), verifies it and makes it
   * the CRM worksheet. An earlier uncertain request is checked first, so a
   * retry never creates a second worksheet. A taken name is refused.
   */
  async createWorksheet(input: { title: string; spreadsheetId?: string; spreadsheetTitle?: string }): Promise<CrmView> {
    if (!this.d.workbook) throw new AgentError('INVALID_STATE', 'Creating worksheets is not available.', false);
    this.guardNetwork();
    this.assertNoActiveRun('create a worksheet');
    this.progress.clear();
    const s = await this.state();
    const acct = await this.binding(s.config, true);
    if (HELD.has(acct.status)) throw accountHoldError(acct.status);
    if (await this.openWrite(s)) throw new AgentError('INVALID_STATE', 'A write to the current worksheet is unconfirmed. Check the sheet (reconcile) before switching worksheets.', false);
    const spreadsheetId = input.spreadsheetId ?? s.config.sheet?.spreadsheetId;
    if (!spreadsheetId) throw new AgentError('INVALID_STATE', 'Open the CRM spreadsheet first.', false);
    const spreadsheetTitle = input.spreadsheetTitle ?? (s.config.sheet?.spreadsheetId === spreadsheetId ? s.config.sheet.spreadsheetTitle : undefined);
    let touched: WorksheetIntent | undefined;
    // Checked again before every request (#5 item 9): the account seen at the start must still be
    // the connected one, also while nothing is bound yet (the CRM is bound to it at the end).
    const check = async () => {
      const now = await this.binding(s.config, true);
      if (HELD.has(now.status)) throw accountHoldError(now.status);
      if (acct.current !== undefined && now.current !== acct.current) throw accountHoldError('mismatch');
    };
    const wb = this.d.workbook(spreadsheetId);
    const deps: WorksheetDeps = {
      workbook: { listSheets: async () => (await check(), wb.listSheets()), addSheet: async (sheet) => (await check(), wb.addSheet(sheet)) },
      transport: (ref) => this.guarded(this.d.transport(ref), check),
      now: this.now,
      newId: this.d.newId,
      save: async (intent) => {
        touched = intent;
        await this.saveSheetIntent(intent);
      },
    };
    const schema = s.config.schema;
    let done: WorksheetIntent | undefined;
    for (const open of s.sheetIntents.filter((i) => i.spreadsheetId === spreadsheetId && (i.status === 'pending' || i.status === 'uncertain'))) {
      const r = await reconcileWorksheet(structuredClone(open), deps, schema);
      await this.worksheetAudit(r);
      if (r.status === 'verified' && !done) done = r;
    }
    if (!done) {
      touched = undefined;
      try {
        done = await createWorksheet({ spreadsheetId, title: input.title, schema }, deps);
      } catch (e) {
        // The worksheet module reports a refused request as "not confirmed"; say why when the account changed.
        await check();
        throw e;
      } finally {
        const t = touched as WorksheetIntent | undefined;
        if (t) await this.worksheetAudit(t);
      }
    }
    const ref = { spreadsheetId, sheetId: done.sheetId, sheetTitle: done.title, ...(spreadsheetTitle && { spreadsheetTitle }) };
    await this.d.store.update((st) => {
      // The queue moves to the new worksheet (its contacts become new rows); jobs and colours do not.
      this.switchSheet(st, ref, true);
      st.config.sheet = ref;
      if (acct.status === 'none' && acct.current) st.config.accountId = acct.current;
    });
    return this.view();
  }

  private async saveSheetIntent(intent: WorksheetIntent): Promise<void> {
    await this.d.store.update((st) => {
      st.sheetIntents = [structuredClone(intent), ...st.sheetIntents.filter((i) => i.id !== intent.id)].slice(0, 10);
    });
  }

  private async worksheetAudit(i: WorksheetIntent): Promise<void> {
    const outcome: CrmAuditEvent['outcome'] = i.status === 'verified' ? 'verified' : i.status === 'uncertain' || i.status === 'pending' ? 'uncertain' : 'failed';
    await this.audit({ kind: 'worksheet', rows: 1, cells: i.headers.length, outcome, ...(i.failure && { failure: i.failure }) });
  }

  async run(jobId: string): Promise<SyncJob> {
    return this.tracked(jobId, async () => {
      const { s, t } = await this.transport(true, jobId);
      await this.assertNoOtherIntent(s, jobId);
      return this.adoptWritten(await this.engine(s, t).run(jobId));
    });
  }

  /**
   * Runs `fn` as the active sync of this worker. A run that throws (storage
   * full, an unexpected error) never leaves its job "running" (#76, P1): it
   * is settled like after a restart, paused, or needs reconciliation when a
   * write may be in flight. Then the error is passed on.
   */
  private async tracked(jobId: string, fn: () => Promise<SyncJob>): Promise<SyncJob> {
    return this.exclusive(jobId, 'start another sync', async () => {
      try {
        return await fn();
      } catch (e) {
        await this.settleRunning(jobId).catch(() => undefined);
        throw e;
      }
    });
  }

  /**
   * The professional evidence kept from the last import follows cells this
   * sync wrote and read back. Otherwise the next preview would take our own
   * write for a change in the worksheet and hold the contact back.
   */
  private async adoptWritten(job: SyncJob): Promise<SyncJob> {
    const verified = new Set(job.results.filter((r) => r.result === 'verified').map((r) => r.contactId));
    const evidence = new Set<string>(['role', 'company', 'location', ...ICP_INPUT_FIELDS]);
    const written = job.intents.filter((i) => i.kind !== 'format' && ['verified', 'partial', 'reconciled'].includes(i.status))
      .flatMap((i) => i.rows).filter((r) => verified.has(r.contactId))
      .flatMap((r) => r.cells.filter((c) => evidence.has(c.key)).map((c) => ({ contactId: r.contactId, key: c.key as keyof ContactInputs, value: c.after.trim().slice(0, 200) })));
    if (written.length) {
      await this.d.store.update((st) => {
        const queued = new Set(st.queue.map((q) => q.id));
        for (const { contactId, key, value } of written) if (queued.has(contactId)) st.inputs[contactId] = { ...st.inputs[contactId], [key]: value };
      });
    }
    return job;
  }

  private async assertNoOtherIntent(s: CrmState, jobId: string): Promise<void> {
    if (s.jobs.some((j) => j.id !== jobId && hasOpenIntent(j)) || await this.d.imports?.hasOpenWrite()) {
      throw new AgentError('INVALID_STATE', 'Reconcile the previous write before starting another sync.', false);
    }
  }

  /** Stores a job left "running" by a run that is no longer active as paused or needing reconciliation. */
  private async settleRunning(jobId: string): Promise<SyncJob | undefined> {
    const job = await this.d.store.getJob(jobId);
    if (!job || job.status !== 'running') return undefined;
    const settled = CrmSyncEngine.recover(job);
    settled.updatedAt = this.now();
    delete settled.pauseRequested;
    await this.d.store.putJob(settled);
    return settled;
  }

  async pause(jobId: string): Promise<SyncJob> {
    // A job "running" with no active run in this worker is stuck: Pause frees it.
    if (!activeRuns.has(jobId)) {
      const settled = await this.settleRunning(jobId);
      if (settled) return settled;
    }
    // Pausing sends nothing to Google: allowed whatever account is connected.
    const { s, t } = await this.transport(false);
    return this.engine(s, t).pause(jobId);
  }

  async resume(jobId: string): Promise<SyncJob> {
    return this.tracked(jobId, async () => {
      const { s, t } = await this.transport(true, jobId);
      await this.assertNoOtherIntent(s, jobId);
      return this.adoptWritten(await this.engine(s, t).resume(jobId));
    });
  }

  async reconcile(jobId: string): Promise<SyncJob> {
    return this.exclusive(jobId, 'check the sheet', async () => {
      const { s, t } = await this.transport();
      return this.adoptWritten(await this.engine(s, t).reconcile(jobId));
    });
  }

  async cancel(jobId: string): Promise<SyncJob> {
    // Discarding a job is local only: allowed whatever account is connected.
    return this.exclusive(jobId, 'discard the sync', async () => {
      const { s, t } = await this.transport(false);
      return this.engine(s, t).cancel(jobId);
    });
  }

  /** CSV of local captures, formula-guarded (cells starting with = + - @ get a leading '). */
  async exportCsv(): Promise<string> {
    const s = await this.state();
    const header = ['contact', ...CONTACT_FIELDS, 'source', 'captured_on', 'lawful_basis'];
    const rows = s.captures.map((c) => [c.contactId, ...CONTACT_FIELDS.map((f) => c.fields[f] ?? ''), c.provenance.source, c.provenance.capturedOn, c.provenance.lawfulBasis]);
    return toCsv([header, ...rows], { guardFormulas: true });
  }

  private async audit(e: CrmAuditEvent): Promise<void> {
    if (!this.d.audit) return;
    const outcome: AuditEntry['outcome'] = e.outcome === 'verified' || e.outcome === 'reconciled' ? 'success' : e.outcome === 'blocked' ? 'blocked' : 'failure';
    await this.d.audit({
      timestamp: this.now(),
      executionId: `crm-${contactRef(String(this.now()))}`,
      initiator: 'user',
      actionType: 'tableWrite',
      action: { crm: e.kind, rows: e.rows, cells: e.cells, result: e.outcome },
      origin: 'https://sheets.googleapis.com',
      risk: 'sensitive',
      outcome,
      ...(e.failure && { errorCode: e.failure }),
    });
  }
}
