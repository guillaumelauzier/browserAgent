/**
 * Property-style test of the delivery receipt (#37) and master register (#38)
 * gates: for seeded random combinations of faults, the gate opens ONLY when
 * every receipt is freshly verified and every register row matches, through
 * both Session 02's `runRegisterGate` and the Session 03 hub. Drive and Sheets
 * calls are counted: no pass happens without content reads.
 *
 * Fake read-only Drive and Sheets, synthetic IDs, deterministic seed: fixture
 * results, NOT live certification.
 */
import { describe, expect, it } from 'vitest';
import { runRegisterGate, type RegisterRow } from '../../src/research/orchestration/registerGate';
import type { DeliveryReceipt } from '../../src/research/orchestration/deliveryReceipt';
import { gateWorld, GID, HEADER, iso, nextAllowed, rowsOf, verifiedReceipt, WAVE } from '../gateFaultFixtures';
import { T0 } from '../orchestrationFixtures';

/** Each fault alone closes the gate. */
const FAULTS = [
  // receipts / Drive
  'fileEdited',
  'fileMoved',
  'fileTrashed',
  'driveAuth',
  'driveNetwork',
  'metadataOnly',
  'foreignProject',
  'receiptDropped',
  // register / Sheets
  'rowMissing',
  'rowDuplicate',
  'rowWrongFile',
  'rowWrongAssignment',
  'rowStaleTime',
  'rowNotIntegrated',
  'rowWrongWave',
  'rowUnbacked',
  'schemaRenamed',
  'schemaMissing',
  'registerAuth',
  'registerNetwork',
  'historyRemoved',
] as const;
/** None of these closes the gate. */
const BENIGN = ['sameTextNewRevision', 'extraColumn', 'blankRows', 'historyKept'] as const;
type Fault = (typeof FAULTS)[number];
type Benign = (typeof BENIGN)[number];

/** mulberry32: small deterministic PRNG. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEED = 0x5eed_0038;
const RUNS = 240;
const OLD_ROW = ['EV-old1', 'W-000-A1', 'W-000', 'SyntheticGateOld0000', 'archived', iso(T0)];
const OLD_SNAPSHOT: RegisterRow = { row: 2, evidenceId: 'EV-old1', assignmentId: 'W-000-A1', waveId: 'W-000', fileId: 'SyntheticGateOld0000', status: 'archived', updatedAt: iso(T0) };

async function trial(faults: ReadonlySet<Fault>, benign: ReadonlySet<Benign>) {
  const w = await gateWorld();
  const verifyCalls = { before: w.ports.a.calls.length };
  let receipts: DeliveryReceipt[] = [await verifiedReceipt(w, 'a', 1, ['EV-a1', 'EV-a2']), await verifiedReceipt(w, 'a', 2, ['EV-a3'])];
  const contentReads = w.ports.a.calls.slice(verifyCalls.before).filter((c) => c.startsWith('readText:')).length;
  const [r0, r1] = receipts as [DeliveryReceipt, DeliveryReceipt];
  const required = receipts.map((r) => r.assignmentId);

  // Drive-side faults (after verification).
  if (benign.has('sameTextNewRevision')) w.drive.edit(r1.fileId, await w.drive.readText({ id: r1.fileId }), w.drive.now + 1_000);
  if (faults.has('fileEdited')) w.drive.edit(r0.fileId, 'Rewritten synthetic text.', w.drive.now + 2_000);
  if (faults.has('fileMoved')) w.drive.move(r1.fileId, GID.stray);
  if (faults.has('fileTrashed')) w.drive.trash(r0.fileId);
  if (faults.has('driveAuth')) w.drive.failures.set(r1.fileId, 'auth');
  if (faults.has('driveNetwork')) w.ports.a.networkFailures.add(r0.fileId);

  // Register rows, built from the genuine receipts.
  let header = [...HEADER];
  let rows = rowsOf(receipts);
  if (faults.has('rowDuplicate')) rows.push([...rows[0]!]);
  if (faults.has('rowWrongFile')) rows[2]![3] = r0.fileId;
  if (faults.has('rowWrongAssignment')) rows[0]![1] = r1.assignmentId;
  if (faults.has('rowStaleTime')) rows[1]![5] = iso(T0);
  if (faults.has('rowNotIntegrated')) rows[2]![4] = 'pending';
  if (faults.has('rowWrongWave')) rows[0]![2] = 'W-009';
  if (faults.has('rowUnbacked')) rows.push(['EV-a9', r0.assignmentId, WAVE, r0.fileId, 'integrated', rows[0]![5]!]);
  if (faults.has('rowMissing')) rows.splice(1, 1);
  const history = benign.has('historyKept') || faults.has('historyRemoved');
  if (benign.has('historyKept') && !faults.has('historyRemoved')) rows.unshift([...OLD_ROW]);
  if (benign.has('extraColumn')) {
    header = [...header, 'Notes'];
    rows = rows.map((r) => [...r, 'synthetic note']);
  }
  if (benign.has('blankRows')) rows.splice(1, 0, ['', '', ''], []);
  if (faults.has('schemaRenamed')) header[header.indexOf('wave_id')] = 'wave';
  if (faults.has('schemaMissing')) header.splice(header.indexOf('status'), 1);

  // Receipt-side faults (what the loop passes in).
  if (faults.has('metadataOnly')) receipts[1] = { ...r1, content: 'metadata_only', contentFingerprint: undefined as never };
  if (faults.has('foreignProject')) receipts[0] = { ...receipts[0]!, projectId: 'prj-b' };
  if (faults.has('receiptDropped')) receipts = receipts.slice(1);

  w.sheets.a.values = [header, ...rows];
  w.sheets.a.failure = faults.has('registerAuth') ? 'auth' : faults.has('registerNetwork') ? 'network' : undefined;
  const common = { waveId: WAVE, receipts, requiredAssignmentIds: required, requireContentVerification: true, ...(history && { previousSnapshot: [OLD_SNAPSHOT] }) };

  w.ports.a.calls.length = 0;
  w.sheets.a.calls.length = 0;
  const base = await runRegisterGate({ ...common, projectId: 'prj-a', drive: w.projects.a.drive, sheets: w.sheets.a, drivePort: w.ports.a });
  const baseDrive = [...w.ports.a.calls];
  const baseSheets = w.sheets.a.calls.length;
  w.ports.a.calls.length = 0;
  const hub = await (await w.hub.verifier('prj-a')).runRegisterGate(common);
  return { base, hub, receipts, contentReads, baseDrive, baseSheets, hubDrive: [...w.ports.a.calls] };
}

describe('gate property: opens only when every receipt is fresh and every row matches (#37, #38)', () => {
  it(`${RUNS} seeded random fault combinations (seed ${SEED.toString(16)})`, async () => {
    const next = rng(SEED);
    const seen = new Map<string, number>();
    let passes = 0;
    for (let i = 0; i < RUNS; i++) {
      // About one run in four has no fault, so passes are exercised too.
      const clean = next() < 0.25;
      const faults = new Set<Fault>(clean ? [] : FAULTS.filter(() => next() < 0.12));
      if (!clean && !faults.size) faults.add(FAULTS[Math.floor(next() * FAULTS.length)]!);
      const benign = new Set<Benign>(BENIGN.filter(() => next() < 0.5));
      for (const f of [...faults, ...benign]) seen.set(f, (seen.get(f) ?? 0) + 1);
      const label = `run ${i}: faults [${[...faults].join(', ')}] benign [${[...benign].join(', ')}]`;

      const t = await trial(faults, benign);
      const expectOpen = faults.size === 0;
      expect(t.base.open, `${label} base problems: ${t.base.problems.map((p) => p.kind).join(',')}`).toBe(expectOpen);
      expect(t.hub.open, `${label} hub problems: ${t.hub.problems.map((p) => p.kind).join(',')}`).toBe(expectOpen);
      expect(nextAllowed(t.base), label).toBe(expectOpen);
      if (!expectOpen) {
        expect(t.base.problems.length, label).toBeGreaterThan(0);
        continue;
      }
      passes++;
      // A pass needs: content read at verification, every receipt content-checked,
      // every receipt's file re-read in Drive by the gate, and one register read.
      expect(t.contentReads, label).toBeGreaterThanOrEqual(t.receipts.length);
      expect(t.receipts.every((r) => r.method === 'drive_api' && r.content === 'checked' && !!r.contentFingerprint)).toBe(true);
      for (const r of t.receipts) {
        expect(t.baseDrive, label).toContain(`fileMeta:${r.fileId}`);
        expect(t.hubDrive, label).toContain(`fileMeta:${r.fileId}`);
      }
      expect(t.baseSheets, label).toBe(1);
      expect(t.baseDrive.length + t.contentReads, label).toBeGreaterThan(0);
    }
    expect(passes).toBeGreaterThanOrEqual(30);
    for (const f of [...FAULTS, ...BENIGN]) expect(seen.get(f) ?? 0, `fault ${f} exercised`).toBeGreaterThanOrEqual(5);
  }, 60_000);

  it('a gate with zero content reads never passes (Drive recheck skipped → content must come from verification)', async () => {
    const w = await gateWorld();
    const r = await verifiedReceipt(w, 'a', 1);
    // A receipt that never had its text read (metadata-only) cannot pass a content-mandatory gate.
    const meta: DeliveryReceipt = { ...r, content: 'metadata_only', contentFingerprint: undefined as never, evidenceIdsFound: [] };
    w.sheets.a.values = [HEADER, ...rowsOf([meta])];
    const g = await runRegisterGate({ projectId: 'prj-a', waveId: WAVE, receipts: [meta], requiredAssignmentIds: [meta.assignmentId], requireContentVerification: true, drive: w.projects.a.drive, sheets: w.sheets.a, drivePort: w.ports.a });
    expect(g.open).toBe(false);
    expect(nextAllowed(g)).toBe(false);
  });
});
