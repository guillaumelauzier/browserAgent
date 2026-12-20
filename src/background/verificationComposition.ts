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
import { createDriveReadPort, createSheetsReadPort, type DriveReadSource, type SheetsReadSource } from '../research/verification/drivePorts';
import { createVerificationHub, ProjectScopeError, type FileIndexSink, type ProjectPorts, type ReceiptLedger, type VerificationHub } from '../research/verification/projectScope';
import type { ProjectVerificationProfile, ScopeEntry } from '../research/verification/projectProfile';
import type { DeliveryReceipt } from '../research/orchestration/deliveryReceipt';
import type { RegistryStore } from '../research/orchestration/RegistryStore';
import type { LoopRepository } from '../research/loop/LoopRepository';
import type { LoopVerificationHook } from '../research/loop/hubGate';

/** The loop's read-only Drive and Sheets ports (`LoopOrchestrationDeps.drive` / `.sheets`). */
export function createLoopReadPorts(drive: DriveReadSource, sheets: SheetsReadSource): ProjectPorts {
  return { drive: createDriveReadPort(drive), sheets: createSheetsReadPort(sheets) };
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
}

/** The background hub, its seeding and the profile lookup the loop needs (`loopVerificationHook`). */
export interface BackgroundVerification {
  hub: VerificationHub;
  /** Settles once the ledger seeding finished; never rejects (a failure is reported once and kept in `seedFailed`). */
  ready: Promise<void>;
  /** True once seeding failed: the hook then fails closed (no verifier) until the extension restarts. */
  seedFailed(): boolean;
  /** The stored verification profile of one project, if any. */
  profile(projectId: string): Promise<ProjectVerificationProfile | undefined>;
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
  const entries = async (): Promise<ScopeEntry[]> => {
    const [projects, profiles] = await Promise.all([deps.registry.list(), deps.profiles.all()]);
    const byId = new Map(profiles.map((p) => [p.projectId, p]));
    return projects.map((project) => {
      const profile = byId.get(project.id);
      return profile ? { project, profile } : { project };
    });
  };
  const currentAccountId = deps.currentAccountId;
  const hub = createVerificationHub({ entries, portsFor: () => deps.ports, ...(deps.fileIndex && { fileIndex: deps.fileIndex }), ...(currentAccountId && { currentAccountId: () => currentAccountId() }) });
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
  return {
    hub,
    ready,
    seedFailed: () => failed,
    profile: async (projectId) => (await deps.profiles.all()).find((p) => p.projectId === projectId),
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
export function loopVerificationHook(v: { hub: VerificationHub; ready?: Promise<void>; seedFailed?: () => boolean; profile?: (projectId: string) => Promise<ProjectVerificationProfile | undefined> }): LoopVerificationHook {
  const profile = v.profile;
  return {
    async verifierFor(projectId) {
      await v.ready;
      // Fail closed: without the stored receipts the ledger would miss earlier deliveries.
      if (v.seedFailed?.()) throw new ProjectScopeError('unknown_project', SEED_FAILED_MESSAGE);
      return v.hub.verifier(projectId);
    },
    withdraw: (receiptId) => v.hub.withdraw(receiptId),
    ...(profile && {
      async minCharsFor(projectId: string) {
        try {
          return (await profile(projectId))?.deliveryPolicy.minChars;
        } catch {
          throw new ProjectScopeError('invalid_profile', 'The verification profile could not be read.');
        }
      },
    }),
  };
}
