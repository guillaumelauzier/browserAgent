/**
 * Background composition of Session 03's production read ports and
 * verification hub (#199, #201) for the research loop (#42).
 *
 * Read-only by construction: the Drive port is built over a `DriveClient`
 * that asks only for `drive.readonly`, and the Sheets port exposes reads only
 * (`getValues`, `getSpreadsheet`). Nothing composed here creates, changes or
 * moves a Drive file or a register row, and no new OAuth scope or Chrome
 * permission is requested.
 *
 * The hub's receipt ledger is seeded from the receipts the loop already
 * stored (IndexedDB, linked projects' `v2.receipt`). The persisted file index
 * (`verificationFileIndex`) stays a lookup hint only: it is written by the
 * hub's verifiers, never read here as evidence.
 */
import { createDriveReadPort, createSheetsReadPort, createVerificationRun, type DriveReadSource, type SheetsReadSource, type VerificationRun } from '../research/verification/drivePorts';
import { planChangeCheck, watchedAssignments, type ChangeCheckPlan, type ChangeTokenStore, type DriveChangesPort } from '../research/verification/changeHints';
import { createVerificationHub, ProjectScopeError, type FileIndexSink, type ProjectPorts, type ReceiptLedger, type VerificationHub } from '../research/verification/projectScope';
import type { ProjectVerificationProfile, ScopeEntry } from '../research/verification/projectProfile';
import type { DeliveryReceipt } from '../research/orchestration/deliveryReceipt';
import type { RegistryStore } from '../research/orchestration/RegistryStore';
import type { LoopRepository } from '../research/loop/LoopRepository';
import type { CheckAssignment, LoopVerificationHook, VerificationPass } from '../research/loop/hubGate';

/**
 * The loop's read-only Drive and Sheets ports (`LoopOrchestrationDeps.drive` /
 * `.sheets`). With `run` (#174 Google perf PR-2), parent-folder metadata read
 * through the Drive port is reused for the rest of that one pass.
 */
export function createLoopReadPorts(drive: DriveReadSource, sheets: SheetsReadSource, run?: VerificationRun): ProjectPorts {
  return { drive: createDriveReadPort(drive, run ? { run } : {}), sheets: createSheetsReadPort(sheets, run?.signal ? { signal: run.signal } : {}) };
}

/**
 * Receipts the loop stored for linked projects, grouped by registry project,
 * oldest first (the ledger keeps the newest when bounded). Only a receipt
 * whose `projectId` is the loop's linked registry project is kept.
 */
export async function storedReceiptsByProject(loops: Pick<LoopRepository, 'listProjects' | 'detail'>): Promise<Map<string, DeliveryReceipt[]>> {
  const out = new Map<string, DeliveryReceipt[]>();
  for (const p of await loops.listProjects()) {
    const registryProjectId = p.orchestration?.registryProjectId;
    if (!registryProjectId) continue;
    const detail = await loops.detail(p.id, 1);
    for (const a of detail?.assignments ?? []) {
      const r = a.v2?.receipt;
      if (!r || r.projectId !== registryProjectId) continue;
      const list = out.get(registryProjectId) ?? [];
      list.push(r);
      out.set(registryProjectId, list);
    }
  }
  for (const list of out.values()) list.sort((a, b) => a.verifiedAt - b.verifiedAt);
  return out;
}

/** Loads the stored receipts into the ledger, per project (replacing what it held for those projects). */
export async function seedReceiptLedger(ledger: ReceiptLedger, loops: Pick<LoopRepository, 'listProjects' | 'detail'>): Promise<number> {
  let n = 0;
  for (const [projectId, receipts] of await storedReceiptsByProject(loops)) {
    ledger.load(projectId, receipts);
    n += receipts.length;
  }
  return n;
}

export interface BackgroundVerificationDeps {
  registry: Pick<RegistryStore, 'list'>;
  profiles: { all(): Promise<ProjectVerificationProfile[]> };
  /** The same read-only ports the loop uses. */
  ports: ProjectPorts;
  loops: Pick<LoopRepository, 'listProjects' | 'detail'>;
  fileIndex?: FileIndexSink;
  /**
   * Opaque ID of the Google account the ports act as now (undefined when
   * unknown), e.g. `google.currentAccountId([SCOPES.driveReadonly])`. Without
   * it, every project bound to an account (profile `accountId`) is held as
   * `auth` and nothing is read for it.
   */
  currentAccountId?: () => Promise<string | undefined>;
  /**
   * The sources the ports were made from. With them, each pass of the loop
   * (`beginPass`) reads through its own ports and `VerificationRun`, so
   * folder metadata is read once per pass. Without them every pass uses
   * `ports` (no memo).
   */
  sources?: { drive: DriveReadSource; sheets: SheetsReadSource };
  /**
   * Read sources whose every token comes from one Google account
   * (`accountBoundTokens(google, () => accountId)`, #253). A project whose
   * profile is bound to an account (`accountId`) is then read only through
   * them, the changes feed included: a token of another account is never
   * used, even if the connected account changes between the account check
   * and a request. Made once per account. Without it, bound projects use
   * `sources` / `ports` (still held by the account check first).
   */
  sourcesFor?: (accountId: string) => { drive: DriveReadSource; sheets: SheetsReadSource };
  /**
   * Per-project Drive changes tokens (#244, ./changeHints.ts). With them the
   * loop plans which assignments to recheck from the changes feed (a hint
   * only); without them every check is a full check, as before.
   */
  changeTokens?: ChangeTokenStore;
}

/** The background hub and its seeding, as the loop needs them (`loopVerificationHook`). */
export interface BackgroundVerification {
  hub: VerificationHub;
  /** Settles once the ledger seeding finished; never rejects (a failure is reported once and kept in `seedFailed`). */
  ready: Promise<void>;
  /** True once seeding failed: the hook then fails closed (no verifier) until the extension restarts. */
  seedFailed(): boolean;
  /**
   * Starts one verification pass of a project (a delivery check or a
   * register gate): until `end()`, the hub reads that project through ports
   * bound to one new `VerificationRun`. Passes of the same project nest (the
   * outer one's run is reused); other projects are unaffected.
   */
  beginPass(projectId: string): VerificationPass;
  /**
   * Plans this check of a project from the Drive changes feed (a hint only,
   * see ./changeHints.ts), or undefined to check everything as before: no
   * token store, an unknown project, or an account that may not be read now
   * (nothing is requested from Google then).
   */
  planCheck(projectId: string, open: readonly CheckAssignment[]): Promise<ChangeCheckPlan | undefined>;
}

/**
 * One hub over every registry project and its stored profile. All projects
 * share the extension's single Google connection, so `portsFor` returns the
 * same read-only ports and `currentAccountId` is that connection's account:
 * a project bound to another account (or any account while it is unknown) is
 * held as `auth` and nothing is read.
 * `ready` settles once the ledger is seeded. A failed seed is reported once
 * through `onSeedError` and kept: the hook then refuses every verifier
 * (fail closed), since receipts the loop stored would otherwise be missing
 * from the cross-project duplicate checks.
 */
export function createBackgroundVerificationHub(deps: BackgroundVerificationDeps, onSeedError?: (e: unknown) => void): BackgroundVerification {
  // The account each project's profile is bound to, as of the last `entries()` read (the hub reads entries before ports).
  const bound = new Map<string, string>();
  const entries = async (): Promise<ScopeEntry[]> => {
    const [projects, profiles] = await Promise.all([deps.registry.list(), deps.profiles.all()]);
    const byId = new Map(profiles.map((p) => [p.projectId, p]));
    bound.clear();
    for (const p of profiles) if (p.accountId) bound.set(p.projectId, p.accountId);
    return projects.map((project) => {
      const profile = byId.get(project.id);
      return profile ? { project, profile } : { project };
    });
  };
  const currentAccountId = deps.currentAccountId;
  // Account-bound sources and their pass-free ports, one per account.
  const perAccount = new Map<string, { sources: { drive: DriveReadSource; sheets: SheetsReadSource }; ports: ProjectPorts }>();
  const accountOf = (projectId: string) => (deps.sourcesFor ? bound.get(projectId) : undefined);
  const forAccount = (accountId: string) => {
    let a = perAccount.get(accountId);
    if (!a) {
      const sources = deps.sourcesFor!(accountId);
      perAccount.set(accountId, (a = { sources, ports: createLoopReadPorts(sources.drive, sources.sheets) }));
    }
    return a;
  };
  // A project's ports: during a pass, ports over the pass's run (made on first use, for the account bound then);
  // outside one, its account's ports or the shared ports.
  const passes = new Map<string, { depth: number; run: VerificationRun; ports?: { key: string; ports: ProjectPorts } }>();
  const portsFor = (projectId: string): ProjectPorts => {
    const accountId = accountOf(projectId);
    const pass = passes.get(projectId);
    const sources = accountId ? forAccount(accountId).sources : deps.sources;
    if (pass && sources) {
      const key = accountId ?? '';
      if (pass.ports?.key !== key) {
        // The bound account changed during the pass: a new run, so folder metadata read as one account never serves another.
        if (pass.ports) pass.run = createVerificationRun();
        pass.ports = { key, ports: createLoopReadPorts(sources.drive, sources.sheets, pass.run) };
      }
      return pass.ports.ports;
    }
    return accountId ? forAccount(accountId).ports : deps.ports;
  };
  const hub = createVerificationHub({ entries, portsFor, ...(deps.fileIndex && { fileIndex: deps.fileIndex }), ...(currentAccountId && { currentAccountId: () => currentAccountId() }) });
  let failed = false;
  const ready = seedReceiptLedger(hub.ledger, deps.loops).then(
    () => undefined,
    (e: unknown) => {
      failed = true;
      try {
        onSeedError?.(e);
      } catch {
        /* reporting must not change the outcome: the failure is kept */
      }
    },
  );
  const beginPass = (projectId: string): VerificationPass => {
    if (!deps.sources && !deps.sourcesFor) return { end: () => undefined };
    let pass = passes.get(projectId);
    if (pass) pass.depth++;
    else passes.set(projectId, (pass = { depth: 1, run: createVerificationRun() }));
    const mine = pass;
    let ended = false;
    return {
      stats: () => ({ ...mine.run.stats }),
      end: () => {
        if (ended) return;
        ended = true;
        // The run (and its folder memo) is dropped with the outermost pass: never kept across passes.
        if (--mine.depth === 0 && passes.get(projectId) === mine) passes.delete(projectId);
      },
    };
  };
  const planCheck = async (projectId: string, open: readonly CheckAssignment[]): Promise<ChangeCheckPlan | undefined> => {
    const store = deps.changeTokens;
    if (!store || !open.length) return undefined;
    await ready;
    if (failed) return undefined;
    const entry = (await entries()).find((e) => e.project.id === projectId);
    if (!entry) return undefined;
    // The feed is a Google request: never under an account this project may not use (no request is made to find out).
    // A bound project's feed is also read only with its own account's token (`sourcesFor`).
    // A project the hub cannot load (invalid profile) or a full queue: no plan; the checks report that themselves.
    try {
      if (!(await (await hub.verifier(projectId)).accountOk()).ok) return undefined;
    } catch (e) {
      if (e instanceof ProjectScopeError) return undefined;
      throw e;
    }
    const port = portsFor(projectId).drive as Partial<DriveChangesPort>;
    return planChangeCheck(
      {
        projectId,
        accountId: currentAccountId ? await currentAccountId() : undefined,
        assignments: watchedAssignments(entry.project, { submissionFolders: entry.profile?.submissionFolders ?? {} }, open),
        fileIndex: hub.ledger.fileIndex(projectId),
      },
      { port, store },
    );
  };
  return {
    hub,
    ready,
    seedFailed: () => failed,
    beginPass,
    planCheck,
  };
}

/** Shown (as the hub-unavailable hold) while the stored receipts are not loaded. */
export const SEED_FAILED_MESSAGE = 'The stored delivery receipts could not be loaded, so cross-project checks would be incomplete. Nothing is verified until the extension restarts and loads them.';

/**
 * The engine's view of the hub (`LoopEngineDeps.verification`): linked loops'
 * delivery and register gates go through `hub.verifier(projectId)` once the
 * ledger is seeded. The hub's verifier records each verified, in-scope
 * receipt itself (in memory, no Google request); a receipt the loop then
 * rejects (an M03 hold, a retry) is withdrawn with `hub.withdraw` (local,
 * idempotent) and never stored, so a restart does not re-seed it.
 */
export function loopVerificationHook(v: { hub: VerificationHub; ready?: Promise<void>; seedFailed?: () => boolean } & Partial<Pick<BackgroundVerification, 'beginPass' | 'planCheck'>>): LoopVerificationHook {
  return {
    ...(v.beginPass && { beginPass: v.beginPass }),
    ...(v.planCheck && { planCheck: v.planCheck }),
    async verifierFor(projectId) {
      await v.ready;
      // Fail closed: without the stored receipts the ledger would miss earlier deliveries.
      if (v.seedFailed?.()) throw new ProjectScopeError('unknown_project', SEED_FAILED_MESSAGE);
      return v.hub.verifier(projectId);
    },
    withdraw: (receiptId) => v.hub.withdraw(receiptId),
  };
}
