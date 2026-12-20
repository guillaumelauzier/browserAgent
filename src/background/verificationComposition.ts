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
import { createVerificationHub, type FileIndexSink, type ProjectPorts, type ReceiptLedger, type VerificationHub } from '../research/verification/projectScope';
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
}

/**
 * One hub over every registry project and its stored profile. All projects
 * share the extension's single Google connection, so `portsFor` returns the
 * same read-only ports; no current account ID is supplied, so a project bound
 * to an account (profile `accountId`) is held as `auth` and nothing is read.
 * `ready` settles once the ledger is seeded (failures are reported, not thrown).
 */
export function createBackgroundVerificationHub(deps: BackgroundVerificationDeps, onSeedError?: (e: unknown) => void): { hub: VerificationHub; ready: Promise<void> } {
  const entries = async (): Promise<ScopeEntry[]> => {
    const [projects, profiles] = await Promise.all([deps.registry.list(), deps.profiles.all()]);
    const byId = new Map(profiles.map((p) => [p.projectId, p]));
    return projects.map((project) => {
      const profile = byId.get(project.id);
      return profile ? { project, profile } : { project };
    });
  };
  const hub = createVerificationHub({ entries, portsFor: () => deps.ports, ...(deps.fileIndex && { fileIndex: deps.fileIndex }) });
  const ready = seedReceiptLedger(hub.ledger, deps.loops).then(
    () => undefined,
    (e: unknown) => onSeedError?.(e),
  );
  return { hub, ready };
}

/**
 * The engine's view of the hub (`LoopEngineDeps.verification`): linked loops'
 * delivery and register gates go through `hub.verifier(projectId)` once the
 * ledger is seeded. The hub's verifier records each verified, in-scope
 * receipt itself (in memory, no Google request); a receipt the loop then
 * rejects (an M03 hold, a retry) is withdrawn with `hub.withdraw` (local,
 * idempotent) and never stored, so a restart does not re-seed it.
 */
export function loopVerificationHook(v: { hub: VerificationHub; ready?: Promise<void> }): LoopVerificationHook {
  return {
    async verifierFor(projectId) {
      await v.ready;
      return v.hub.verifier(projectId);
    },
    withdraw: (receiptId) => v.hub.withdraw(receiptId),
  };
}
