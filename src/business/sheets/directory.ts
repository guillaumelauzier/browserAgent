import type { CrmSheetRef, CrmSheetsTransport } from '../../crm/transport';
import { parseSpreadsheetUrl } from '../../integrations/table/a1';
import { sha256Hex } from '../../research/sources';
import { AgentError } from '../../shared/types/results';
import type { BusinessPorts, BusinessWorkbench } from '../workbench';
import { applyPlan, mergeWritten, planHash, readSheet, reconcile, SHEET_LIMITS, type ApplyPorts, type WriteIntent } from './apply';
import { EMPTY_BRIEF, marketCompany, normalizeBrief, proposeMarketRoles, type MarketBrief, type MarketDecision } from './market';
import { planSheet, type SheetBinding, type SheetPlan, type Written } from './plan';
import { buildRows, companyKeys, VIEWS, type View } from './views';

const STORE = 'businessDirectories';
const HEADER = 1;
const LAST_COL = 26;
const MAX_DECISIONS = 500;
const MAX_GIVEN_UP = 20;
const HISTORY_WINDOW = 30 * 86_400_000;

interface Target {
  binding: SheetBinding;
  written: Written;
  pending?: WriteIntent;
}

export interface GivenUpWrite { view: View; sheetId: number; at: number; rows: number; }

interface Directory {
  brief: MarketBrief;
  decisions: MarketDecision[];
  targets: Partial<Record<View, Target>>;
  /** Writes whose result nobody will know: the owner gave up reading them back. Numbers only. */
  givenUp?: GivenUpWrite[];
}

interface Directories { version: 1; ventures: Record<string, Directory>; }

export interface DirectoryPorts {
  area: BusinessPorts['area'];
  workbench: Pick<BusinessWorkbench, 'get'>;
  now(): number;
  newId(): string;
  account(): Promise<string | undefined>;
  workbook(account: string, spreadsheetId: string): Promise<{ sheetId: number; title: string; rowCount: number; columnCount: number }[]>;
  transport(account: string, sheet: CrmSheetRef): Pick<CrmSheetsTransport, 'sheetId' | 'readRows' | 'readRowSets' | 'writeValues' | 'ensureRows'>;
}

const refuse = (message: string): never => { throw new AgentError('INVALID_STATE', message, false); };
const targetInfo = (target: Target | undefined) => target && ({ sheetId: target.binding.sheetId, pending: !!target.pending });

export interface DirectoryPreview {
  hash: string;
  // Only return the fields needed to identify the destination and the exact proposed changes.
  destination: { spreadsheetUrl: string; worksheet: string; sheetId: number };
  changes: SheetPlan['changes'];
  held: SheetPlan['held'];
  unplaced: SheetPlan['unplaced'];
  unchanged: number;
}

/** Owner-scoped, numeric worksheet bindings with intent persisted before every write. */
export class BusinessDirectory {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly ports: DirectoryPorts) {}

  private async load(): Promise<Directories> {
    const stored = (await this.ports.area.get(STORE))[STORE];
    if (stored === undefined) return { version: 1, ventures: {} };
    const value = stored as Directories;
    if (value?.version !== 1 || !value.ventures) return refuse('The business directory store format is unsupported.');
    return value;
  }

  private save(store: Directories) { return this.ports.area.set({ [STORE]: store }); }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private directory(store: Directories, ventureId: string): Directory {
    return store.ventures[ventureId] ??= { brief: EMPTY_BRIEF, decisions: [], targets: {} };
  }

  async view(ventureId: string) {
    const venture = await this.ports.workbench.get(ventureId);
    const directory = this.directory(await this.load(), ventureId);
    const now = this.ports.now();
    const companies = await Promise.all(venture.companies.map(async (c) => {
      const report = await marketCompany(c.record, directory.brief, directory.decisions, now - HISTORY_WINDOW, now, c.identity.status === 'consistent');
      const citedIds = new Set(report.proposals.flatMap((p) => p.observationIds));
      const evidence = Object.values(c.record.fields).flat().filter((o) => citedIds.has(o.id));
      return { companyId: c.profile.id, name: c.profile.name, identity: c.identity, proposals: report.proposals, evidence, changes: report.changes, refresh: report.refresh };
    }));
    return { brief: directory.brief, companies, targets: { partners: targetInfo(directory.targets.partners), competitors: targetInfo(directory.targets.competitors) }, givenUp: directory.givenUp ?? [] };
  }

  brief(ventureId: string, input: MarketBrief) {
    return this.serial(async () => {
      await this.ports.workbench.get(ventureId);
      const brief = normalizeBrief(input, this.ports.now());
      if (!brief) return refuse('Use up to ten terms per field, two-letter market codes and recognized business model labels.');
      const store = await this.load();
      this.directory(store, ventureId).brief = brief;
      await this.save(store);
      return true as const;
    });
  }

  decide(ventureId: string, companyId: string, digest: string, verdict: MarketDecision['verdict']) {
    return this.serial(async () => {
      const venture = await this.ports.workbench.get(ventureId);
      const file = venture.companies.find((c) => c.profile.id === companyId);
      if (!file || (verdict !== 'confirmed' && verdict !== 'rejected')) return refuse('Choose a company and current classification in this venture.');
      const store = await this.load();
      const directory = this.directory(store, ventureId);
      const now = this.ports.now();
      if (file.identity.status !== 'consistent' || !(await proposeMarketRoles(file.record, directory.brief, now)).some((p) => p.digest === digest)) return refuse('The classification evidence changed. Review the current proposal.');
      directory.decisions = [...directory.decisions.filter((d) => d.digest !== digest), { digest, verdict, at: now }];
      if (directory.decisions.length > MAX_DECISIONS) {
        // Room is made by decisions about evidence or a brief that no longer exists. What applies now always stays.
        const current = new Set((await Promise.all(venture.companies.map((c) => proposeMarketRoles(c.record, directory.brief, now)))).flat().map((p) => p.digest));
        let over = directory.decisions.length - MAX_DECISIONS;
        directory.decisions = directory.decisions.filter((d) => current.has(d.digest) || over-- <= 0);
        if (directory.decisions.length > MAX_DECISIONS) return refuse('The classification history has reached its limit.');
      }
      await this.save(store);
      return true as const;
    });
  }

  link(ventureId: string, view: View, url: string) {
    return this.serial(async () => {
      await this.ports.workbench.get(ventureId);
      const store = await this.load();
      const d = this.directory(store, ventureId);
      if (!VIEWS.includes(view)) return refuse('Choose a company directory view.');
      if (d.targets[view]?.pending) return refuse('Reconcile the previous write before changing its worksheet.');
      let address: URL | undefined;
      try { address = new URL(url); } catch { /* Invalid addresses are refused below. */ }
      if (address?.origin !== 'https://docs.google.com' || address.username || address.password || !/^\/spreadsheets\/d\/[A-Za-z0-9_-]+(?:\/|$)/.test(address.pathname)) return refuse('Open the destination Google Sheet and paste the link for its selected worksheet.');
      const parsed = parseSpreadsheetUrl(address.href);
      if (!parsed || !Number.isSafeInteger(parsed.gid) || parsed.gid! < 0 || parsed.gid! > 2_147_483_647) return refuse('The Google Sheets link must include its numeric worksheet tab.');
      const accountId = await this.ports.account();
      if (!accountId) return refuse('Connect the Google account that owns this directory.');
      const binding: SheetBinding = { view, accountId, spreadsheetId: parsed.spreadsheetId, sheetId: parsed.gid! };
      if (Object.entries(store.ventures).some(([id, state]) => VIEWS.some((otherView) => {
        const other = state.targets[otherView]?.binding;
        return (id !== ventureId || otherView !== view) && other?.spreadsheetId === binding.spreadsheetId && other.sheetId === binding.sheetId;
      }))) return refuse('This worksheet already belongs to another business directory. Choose a separate tab.');
      const { transport } = await this.destination(binding);
      const sheet = await readSheet(transport, HEADER, LAST_COL);
      if (!sheet || !planSheet(binding, { rows: [], unplaced: [] }, sheet, {}).ok) return refuse('Use a dedicated worksheet with the expected directory headers and bounded row size.');
      const previous = d.targets[view];
      d.targets[view] = { binding, written: previous?.binding.accountId === binding.accountId && previous.binding.spreadsheetId === binding.spreadsheetId && previous.binding.sheetId === binding.sheetId ? previous.written : {} };
      await this.save(store);
      return true as const;
    });
  }

  unlink(ventureId: string, view: View) {
    return this.serial(async () => {
      await this.ports.workbench.get(ventureId);
      const store = await this.load();
      const directory = this.directory(store, ventureId);
      if (!VIEWS.includes(view)) return refuse('Choose a company directory view.');
      if (directory.targets[view]?.pending) return refuse('Reconcile the previous write before unlinking its worksheet.');
      delete directory.targets[view];
      await this.save(store);
      return true as const;
    });
  }

  /** A deleted venture must settle its prior writes first. This also removes its private destination data. */
  removeVenture<T>(ventureId: string, remove: () => Promise<T>): Promise<T> {
    return this.serial(async () => {
      const store = await this.load();
      const d = store.ventures[ventureId];
      if (d && Object.values(d.targets).some((t) => t.pending)) return refuse('Reconcile the directory write before deleting the venture.');
      const result = await remove();
      if (d) {
        delete store.ventures[ventureId];
        await this.save(store);
      }
      return result;
    });
  }

  /** Deletes a company together with the cells kept about it. */
  removeCompany<T>(ventureId: string, companyId: string, remove: () => Promise<T>): Promise<T> {
    return this.serial(async () => {
      const record = (await this.ports.workbench.get(ventureId)).companies.find((c) => c.profile.id === companyId)?.record;
      const store = await this.load();
      const targets = Object.values(store.ventures[ventureId]?.targets ?? {});
      if (targets.some((t) => t.pending?.changes.some((c) => c.recordId === companyId))) return refuse('Reconcile the directory write before deleting this company.');
      const keys = record ? companyKeys(record) : new Set<string>();
      for (const t of targets) t.written = Object.fromEntries(Object.entries(t.written).filter(([key]) => !keys.has(key)));
      // The cells first: if the browser stops in between, the company is still there to delete.
      if (targets.length) await this.save(store);
      return remove();
    });
  }

  /**
   * The owner's way out when a write can never be read back, because the
   * worksheet or the account is gone. It reads once more; only when that fails
   * it forgets the worksheet and notes the result as unknown. Nothing is sent,
   * and nothing counts as written.
   */
  giveUp(ventureId: string, view: View, accepted: boolean) {
    return this.serial(async () => {
      await this.ports.workbench.get(ventureId);
      const store = await this.load();
      const directory = this.directory(store, ventureId);
      const target = this.target(directory, view);
      const { pending } = target;
      if (!pending || accepted !== true) return refuse('Confirm that the result of the pending write may stay unknown.');
      if (this.ports.now() - pending.createdAt < SHEET_LIMITS.lateWriteMs) return refuse('The write may still arrive. Wait five minutes, then reconcile it.');
      try {
        const { transport } = await this.destination(target.binding);
        const read = await reconcile(LAST_COL, this.portsFor(store, target, transport));
        if (read?.ok) return { results: read.results };
      } catch { /* Not readable: that is the case this is for. */ }
      delete directory.targets[view];
      directory.givenUp = [...(directory.givenUp ?? []), { view, sheetId: target.binding.sheetId, at: this.ports.now(), rows: pending.changes.length }].slice(-MAX_GIVEN_UP);
      await this.save(store);
      return { results: null };
    });
  }

  private async destination(binding: SheetBinding) {
    if ((await this.ports.account()) !== binding.accountId) return refuse('Reconnect the Google account that linked this worksheet.');
    const sheet = (await this.ports.workbook(binding.accountId, binding.spreadsheetId)).find((x) => x.sheetId === binding.sheetId);
    if (!sheet || !sheet.rowCount || sheet.rowCount > SHEET_LIMITS.rows + HEADER || !sheet.columnCount || sheet.columnCount > LAST_COL) return refuse('The approved worksheet is missing or exceeds the directory size limit.');
    const transport = this.ports.transport(binding.accountId, { spreadsheetId: binding.spreadsheetId, sheetId: binding.sheetId, sheetTitle: sheet.title });
    // Read every row of the verified grid, including blank gaps. The transport checks the worksheet identity.
    const gridRows = async () => (await this.ports.workbook(binding.accountId, binding.spreadsheetId)).find((x) => x.sheetId === binding.sheetId && x.columnCount > 0 && x.columnCount <= LAST_COL)?.rowCount ?? 0;
    return { sheet, transport: { ...transport, gridRows } };
  }

  private async plan(ventureId: string, directory: Directory, target: Target) {
    const venture = await this.ports.workbench.get(ventureId);
    if (target.pending) return refuse('A previous write needs readback. Reconcile it before previewing again.');
    const now = this.ports.now();
    const companies = await Promise.all(venture.companies.map((c) => marketCompany(c.record, directory.brief, directory.decisions, now - HISTORY_WINDOW, now, c.identity.status === 'consistent')));
    const { view } = target.binding;
    const rows = buildRows(view, companies.map((c) => ({ record: c.record, classifications: c.classifications.filter(({ state }) => state === 'confirmed') })), now);
    const { sheet, transport } = await this.destination(target.binding);
    const before = await readSheet(transport, HEADER, LAST_COL);
    const result = before && planSheet(target.binding, rows, before, target.written);
    if (!result || !result.ok) return refuse('The worksheet headers changed or the directory exceeds its row limit.');
    const approvalHash = await sha256Hex(JSON.stringify([ventureId, sheet.title, await planHash(result.plan), result.plan.held, result.plan.unplaced]));
    return { sheet, transport, plan: result.plan, approvalHash };
  }

  preview(ventureId: string, view: View): Promise<DirectoryPreview> {
    return this.serial(async () => {
      const directory = this.directory(await this.load(), ventureId);
      const target = this.target(directory, view);
      const { plan, sheet, approvalHash } = await this.plan(ventureId, directory, target);
      return { hash: approvalHash, destination: { spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${plan.binding.spreadsheetId}/edit#gid=${sheet.sheetId}`, worksheet: sheet.title, sheetId: sheet.sheetId }, changes: plan.changes, held: plan.held, unplaced: plan.unplaced, unchanged: plan.unchanged };
    });
  }

  private target(directory: Directory, view: View): Target {
    return (VIEWS.includes(view) && directory.targets[view]) || refuse('Link a worksheet for this view first.');
  }

  private portsFor(store: Directories, target: Target, transport: ApplyPorts['transport']): ApplyPorts {
    return {
      transport, spreadsheetId: target.binding.spreadsheetId, accountId: this.ports.account, newId: this.ports.newId, now: this.ports.now,
      pendingIntent: async () => target.pending,
      saveIntent: async (intent) => { target.pending = intent; await this.save(store); },
      settleIntent: async (id, written, rekeyed) => {
        if (target.pending?.id !== id) return refuse('The pending write changed. Recheck the directory.');
        target.written = mergeWritten(target.written, written, rekeyed);
        delete target.pending;
        await this.save(store);
      },
    };
  }

  apply(ventureId: string, view: View, hash: string) {
    return this.serial(async () => {
      const store = await this.load();
      const directory = this.directory(store, ventureId);
      const target = this.target(directory, view);
      const { plan, transport, approvalHash } = await this.plan(ventureId, directory, target);
      if (hash !== approvalHash || !plan.changes.length) return refuse('The proposed change or destination changed. Review a new exact preview.');
      return applyPlan(plan, { binding: target.binding, planHash: await planHash(plan), changeIds: plan.changes.map((c) => c.id) }, LAST_COL, this.portsFor(store, target, transport));
    });
  }

  reconcile(ventureId: string, view: View) {
    return this.serial(async () => {
      await this.ports.workbench.get(ventureId);
      const store = await this.load();
      const target = this.target(this.directory(store, ventureId), view);
      const { transport } = await this.destination(target.binding);
      return (await reconcile(LAST_COL, this.portsFor(store, target, transport))) ?? null;
    });
  }
}
