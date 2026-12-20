/**
 * Verification hub API for Session 02 (part of #5; consumers #201, #230):
 * `claimedFileIds` pass-through, `withdraw(receiptId)` and a local `admit`.
 * Synthetic IDs and fake read-only ports only: nothing here talks to Google.
 * These are mock results, not live certification.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  baselineFolder,
  verifyDelivery,
  type DeliveryCheck,
  type DeliveryReceipt,
  type DriveReadPort,
  type FolderBaseline,
} from "../../src/research/orchestration/deliveryReceipt";
import {
  runRegisterGate,
  type GateResult,
  type RegisterRow,
} from "../../src/research/orchestration/registerGate";
import { parseDeliveryReport } from "../../src/research/orchestration/assignmentProtocol";
import type { RegistryProject } from "../../src/research/orchestration/registry";
import {
  normalizeProfile,
  type ProfileInput,
} from "../../src/research/verification/projectProfile";
import {
  createReceiptLedger,
  createVerificationHub,
  receiptId,
  redactIds,
  SCOPE_MESSAGES,
  type ProjectPorts,
} from "../../src/research/verification/projectScope";
import {
  FILE_INDEX_KEY,
  FileIndexStore,
} from "../../src/research/verification/profileStore";
import { FakeDrive, FakeSheet } from "../orchestrationDriveFakes";
import { fixtureProject, T0 } from "../orchestrationFixtures";
import { CANARY_ID, j } from "../privacyCanaries";

const DISPATCH = T0 + 60 * 60_000;
const LATER = DISPATCH + 30 * 60_000;
const NOW = LATER + 60_000;
const WAVE = "W-001";
const MIN_CHARS = 80;

const ID = {
  rootA: "SyntheticHubRootA0000",
  rootB: "SyntheticHubRootB0000",
  libA: "SyntheticHubLibraryA0000",
  stray: "SyntheticHubStray0000",
  sheetA: "SyntheticHubSheetA0000",
  sheetB: "SyntheticHubSheetB0000",
  claimed: "SyntheticHubClaimed0000",
};
const ALL_IDS = Object.values(ID);

type Tag = "a" | "b";

const body = (assignmentId: string, evidence: readonly string[]) =>
  [
    `Assignment ${assignmentId}`,
    "## Findings",
    "Synthetic paragraph about fictional research. ".repeat(4),
    `Evidence: ${evidence.join(", ")}.`,
  ].join("\n");

const report = (
  assignmentId: string,
  agentId: string,
  fileId: string,
  evidence: readonly string[],
) =>
  parseDeliveryReport(
    `Done.\n\`\`\`json\n${JSON.stringify({ type: "delivery_receipt", assignment_id: assignmentId, agent_id: agentId, wave_id: WAVE, file_id: fileId, status: "published", evidence_ids: evidence })}\n\`\`\``,
    assignmentId,
  );

/** Counts every port call, so a test can prove nothing was read. */
class CountingPort implements DriveReadPort {
  readonly calls: string[] = [];
  /** Optional hook after a text read (simulates a document still being edited). */
  afterRead?: (id: string) => void;
  constructor(private readonly drive: FakeDrive) {}
  fileMeta(id: string) {
    this.calls.push(`fileMeta:${id}`);
    return this.drive.fileMeta(id);
  }
  listFolder(folderId: string, modifiedAfter?: Date) {
    this.calls.push(`listFolder:${folderId}`);
    return this.drive.listFolder(folderId, modifiedAfter);
  }
  async readText(file: { id: string; mimeType?: string }) {
    this.calls.push(`readText:${file.id}`);
    const text = await this.drive.readText(file);
    this.afterRead?.(file.id);
    return text;
  }
}

interface World {
  drive: FakeDrive;
  projects: Record<Tag, RegistryProject>;
  ports: Record<Tag, CountingPort>;
  sheets: Record<Tag, FakeSheet>;
  account: Record<Tag, string | undefined>;
  baselines: Record<Tag, FolderBaseline>;
  hub: ReturnType<typeof createVerificationHub>;
  index: FileIndexStore;
  area: Record<string, unknown>;
}

/**
 * Two projects configured as the loop configures a linked project: no
 * submission-folder mapping (the root is the authorized folder) and, unless a
 * test says otherwise, no bound account.
 */
async function world(
  over: {
    profiles?: Partial<Record<Tag, Partial<ProfileInput>>>;
    drive?: Partial<Record<Tag, Partial<RegistryProject["drive"]>>>;
  } = {},
): Promise<World> {
  const drive = new FakeDrive(T0);
  drive.folder(ID.rootA);
  drive.folder(ID.rootB);
  drive.folder(ID.libA);
  drive.folder(ID.stray);
  const mk = (t: Tag): RegistryProject => {
    const p = fixtureProject({
      id: `prj-${t}`,
      tag: t,
      perplexity: 2,
      gemini: 0,
    });
    return {
      ...p,
      drive: {
        folderId: t === "a" ? ID.rootA : ID.rootB,
        registerSpreadsheetId: t === "a" ? ID.sheetA : ID.sheetB,
        registerRange: "Register!A1:H",
        libraryFolderIds: t === "a" ? [ID.libA] : [],
        ...over.drive?.[t],
      },
    };
  };
  const projects = { a: mk("a"), b: mk("b") };
  for (const p of Object.values(projects))
    if (!drive.nodes.has(p.drive.folderId!)) drive.folder(p.drive.folderId!);
  const profiles = {
    a: normalizeProfile({ projectId: "prj-a", ...over.profiles?.a }, T0),
    b: normalizeProfile({ projectId: "prj-b", ...over.profiles?.b }, T0),
  };
  const ports = { a: new CountingPort(drive), b: new CountingPort(drive) };
  const sheets = { a: new FakeSheet(), b: new FakeSheet() };
  const account: Record<Tag, string | undefined> = {
    a: undefined,
    b: undefined,
  };
  const baselines = {} as Record<Tag, FolderBaseline>;
  for (const t of ["a", "b"] as const) {
    const b = await baselineFolder(drive, [projects[t].drive.folderId!], T0);
    if (!b.ok) throw new Error("baseline failed");
    baselines[t] = b.baseline;
  }
  drive.now = LATER;
  const area: Record<string, unknown> = {};
  const index = new FileIndexStore({
    get: async (k: string) =>
      k in area ? { [k]: structuredClone(area[k]) } : {},
    set: async (items: Record<string, unknown>) =>
      void Object.assign(area, structuredClone(items)),
  });
  const tag = (id: string) => id.slice(-1) as Tag;
  const hub = createVerificationHub({
    entries: () =>
      (["a", "b"] as const).map((t) => ({
        project: projects[t],
        profile: profiles[t],
      })),
    portsFor: (id): ProjectPorts => ({
      drive: ports[tag(id)],
      sheets: sheets[tag(id)],
    }),
    currentAccountId: (id) => account[tag(id)],
    fileIndex: index,
    now: () => NOW,
  });
  return {
    drive,
    projects,
    ports,
    sheets,
    account,
    baselines,
    hub,
    index,
    area,
  };
}

function assignment(
  w: World,
  t: Tag,
  n: number,
  evidence: string[] = [`EV-${t}${n}`],
) {
  const p = w.projects[t];
  const up = t.toUpperCase();
  return {
    assignmentId: `W-001-${up}${n}`,
    agentId: p.researchers[0]!.id,
    expectedFile: `W-001-${up}${n}-Report`,
    driveFolderId: p.drive.folderId!,
    evidenceIds: evidence,
  };
}
type Assignment = ReturnType<typeof assignment>;

/** The loop's own inputs for one delivery check (ResearchLoopEngine.checkReceipt). */
interface LoopCall {
  t: Tag;
  a: Assignment;
  fileId?: string;
  claimed?: string[];
  now?: number;
}

const hubInput = (w: World, c: LoopCall) => ({
  waveId: WAVE,
  assignment: c.a,
  ...(c.fileId && {
    report: report(c.a.assignmentId, c.a.agentId, c.fileId, c.a.evidenceIds),
  }),
  dispatchedAt: DISPATCH,
  baseline: w.baselines[c.t],
  minChars: MIN_CHARS,
  ...(c.claimed && { claimedFileIds: c.claimed }),
  now: () => c.now ?? NOW,
});

/** Exactly the loop's direct call. */
const direct = (w: World, c: LoopCall): Promise<DeliveryCheck> =>
  verifyDelivery(w.ports[c.t], {
    projectId: w.projects[c.t].id,
    waveId: WAVE,
    assignment: c.a,
    ...(c.fileId && {
      report: report(c.a.assignmentId, c.a.agentId, c.fileId, c.a.evidenceIds),
    }),
    dispatchedAt: DISPATCH,
    baseline: w.baselines[c.t],
    authorizedFolderIds: [w.projects[c.t].drive.folderId!],
    minChars: MIN_CHARS,
    receipts: (c.claimed ?? []).map((fileId) => ({ fileId, assignmentId: "" })),
    now: () => c.now ?? NOW,
  });

/** Equal up to ID redaction (the hub replaces IDs in messages with `[id]`). */
const norm = <T extends object>(c: T): T => {
  const ids = [...ALL_IDS];
  const o = { ...c } as Record<string, unknown>;
  for (const k of ["message"])
    if (typeof o[k] === "string") o[k] = redactIds(o[k] as string, ids);
  if (Array.isArray(o.notes))
    o.notes = o.notes.map((n) => redactIds(String(n), ids));
  if (Array.isArray(o.problems))
    o.problems = (o.problems as { message: string }[]).map((p) => ({
      ...p,
      message: redactIds(p.message, ids),
    }));
  return o as T;
};

const deliver = (
  w: World,
  a: Assignment,
  opts: { folder?: string; text?: string; modified?: number; id?: string } = {},
) =>
  w.drive.doc(
    a.expectedFile,
    opts.folder ?? a.driveFolderId,
    opts.text ?? body(a.assignmentId, a.evidenceIds),
    {
      ...(opts.modified !== undefined && { modified: opts.modified }),
      ...(opts.id && { id: opts.id }),
    },
  );

afterEach(() => vi.restoreAllMocks());

describe("hub delivery check equals the loop direct call (claimedFileIds pass-through)", () => {
  type Case = {
    name: string;
    expect: DeliveryCheck["status"];
    reason?: string;
    setup: (w: World) => LoopCall;
  };
  const cases: Case[] = [
    {
      name: "verified",
      expect: "verified",
      setup: (w) => ({
        t: "a",
        a: assignment(w, "a", 1),
        fileId: deliver(w, assignment(w, "a", 1)),
      }),
    },
    {
      name: "verified by folder search (no report)",
      expect: "verified",
      setup: (w) => (
        deliver(w, assignment(w, "a", 1)),
        { t: "a", a: assignment(w, "a", 1) }
      ),
    },
    {
      name: "missing",
      expect: "missing",
      reason: "no_file",
      setup: (w) => ({ t: "a", a: assignment(w, "a", 1) }),
    },
    {
      name: "wrong_folder (outside every project)",
      expect: "rejected",
      reason: "wrong_folder",
      setup: (w) => ({
        t: "a",
        a: assignment(w, "a", 1),
        fileId: deliver(w, assignment(w, "a", 1), { folder: ID.stray }),
      }),
    },
    {
      name: "stale (changed before dispatch)",
      expect: "rejected",
      reason: "stale",
      setup: (w) => ({
        t: "a",
        a: assignment(w, "a", 1),
        fileId: deliver(w, assignment(w, "a", 1), { modified: T0 }),
      }),
    },
    {
      name: "changing (edited while read)",
      expect: "missing",
      reason: "changing",
      setup: (w) => {
        const a = assignment(w, "a", 1);
        const fileId = deliver(w, a);
        w.ports.a.afterRead = (id) =>
          w.drive.edit(id, body(a.assignmentId, a.evidenceIds));
        return { t: "a", a, fileId };
      },
    },
    {
      name: "duplicate (file the loop already claims)",
      expect: "rejected",
      reason: "duplicate",
      setup: (w) => ({
        t: "a",
        a: assignment(w, "a", 1),
        fileId: deliver(w, assignment(w, "a", 1), { id: ID.claimed }),
        claimed: ["SyntheticHubOther0000", ID.claimed],
      }),
    },
    {
      name: "reported file not found",
      expect: "missing",
      reason: "reported_file_not_found",
      setup: (w) => ({
        t: "a",
        a: assignment(w, "a", 1),
        fileId: "SyntheticHubGone0000",
      }),
    },
    {
      name: "denied (403 on the reported file)",
      expect: "inaccessible",
      reason: "denied",
      setup: (w) => {
        const fileId = deliver(w, assignment(w, "a", 1));
        w.drive.failures.set(fileId, "403");
        return { t: "a", a: assignment(w, "a", 1), fileId };
      },
    },
    {
      name: "evidence_missing",
      expect: "rejected",
      reason: "evidence_missing",
      setup: (w) => ({
        t: "a",
        a: assignment(w, "a", 1, ["EV-a1", "EV-a9"]),
        fileId: deliver(w, assignment(w, "a", 1), {
          text: body("W-001-A1", ["EV-a1"]),
        }),
      }),
    },
  ];

  for (const c of cases) {
    it(`${c.name}: same verdict and message; the hub adds no hold`, async () => {
      const w = await world();
      const call = c.setup(w);
      const want = await direct(w, call);
      const got = await (
        await w.hub.verifier("prj-a")
      ).verifyDelivery(hubInput(w, call));
      expect(want.status).toBe(c.expect);
      if (c.reason) expect(want).toMatchObject({ reason: c.reason });
      expect(norm(got.check)).toEqual(norm(want));
      expect(got.verified).toBe(want.status === "verified");
      expect(got.crossProjectDuplicates).toEqual([]);
      if (want.status === "verified") expect(got.scope.status).toBe("in_scope");
    });
  }

  it("existing call signature (no claimedFileIds) still works; ledger receipts can only add a duplicate", async () => {
    const w = await world();
    const a1 = assignment(w, "a", 1);
    const fileId = deliver(w, a1);
    const v = await w.hub.verifier("prj-a");
    const { claimedFileIds: _omit, ...legacy } = hubInput(w, {
      t: "a",
      a: a1,
      fileId,
    });
    expect((await v.verifyDelivery(legacy)).verified).toBe(true);
    // The same file for another assignment: the ledger alone rejects it (an added duplicate, never a removed one).
    const a2 = { ...assignment(w, "a", 2), expectedFile: a1.expectedFile };
    const r = await v.verifyDelivery(hubInput(w, { t: "a", a: a2, fileId }));
    expect(r.check).toMatchObject({ status: "rejected", reason: "duplicate" });
    expect(r.verified).toBe(false);
  });

  it("only ADDS holds: cross_project, config conflict (shared Drive root), account, cross-project duplicate", async () => {
    // Cross-project: the file sits in project B's root. Base verdict equals the direct call; scope holds it.
    let w = await world();
    let a = assignment(w, "a", 1);
    let call: LoopCall = {
      t: "a",
      a,
      fileId: deliver(w, a, { folder: ID.rootB }),
    };
    let want = await direct(w, call);
    let got = await (
      await w.hub.verifier("prj-a")
    ).verifyDelivery(hubInput(w, call));
    expect(norm(got.check)).toEqual(norm(want));
    expect(got.scope.status).toBe("cross_project");
    expect(got.verified).toBe(false);

    // Projects sharing a Drive root: Session 02 verifies; the hub holds it as a configuration conflict (fail closed).
    w = await world({ drive: { b: { folderId: ID.rootA } } });
    a = assignment(w, "a", 1);
    call = { t: "a", a, fileId: deliver(w, a) };
    want = await direct(w, call);
    got = await (
      await w.hub.verifier("prj-a")
    ).verifyDelivery(hubInput(w, call));
    expect(want.status).toBe("verified");
    expect(norm(got.check)).toEqual(norm(want));
    expect(got.scope).toMatchObject({
      status: "config_conflict",
      otherProjectIds: ["prj-b"],
      message: SCOPE_MESSAGES.configConflict,
    });
    expect(got.verified).toBe(false);
    expect(w.hub.ledger.receipts("prj-a")).toEqual([]);

    // Account binding: held as auth before any read, even though the direct call would verify.
    w = await world({ profiles: { a: { accountId: "synthetic-account-a" } } });
    w.account.a = "synthetic-account-z";
    a = assignment(w, "a", 1);
    call = { t: "a", a, fileId: deliver(w, a) };
    got = await (
      await w.hub.verifier("prj-a")
    ).verifyDelivery(hubInput(w, call));
    expect(got.check).toMatchObject({ status: "inaccessible", reason: "auth" });
    expect(w.ports.a.calls).toEqual([]);
    expect((await direct(w, call)).status).toBe("verified");
    expect(got.verified).toBe(false);

    // The same evidence ID in two projects: the base verdict is still Session 02's; the duplicate is reported on top.
    w = await world();
    const b = assignment(w, "b", 1, ["EV-shared"]);
    await (
      await w.hub.verifier("prj-b")
    ).verifyDelivery(hubInput(w, { t: "b", a: b, fileId: deliver(w, b) }));
    a = assignment(w, "a", 1, ["EV-shared"]);
    call = { t: "a", a, fileId: deliver(w, a) };
    want = await direct(w, call);
    got = await (
      await w.hub.verifier("prj-a")
    ).verifyDelivery(hubInput(w, call));
    expect(norm(got.check)).toEqual(norm(want));
    expect(got.crossProjectDuplicates.map((d) => d.kind)).toEqual([
      "evidence_id",
    ]);
  });
});

describe("hub register gate equals the direct runRegisterGate", () => {
  const rows = (
    receipts: readonly DeliveryReceipt[],
    status = "integrated",
    extra: string[][] = [],
  ) => [
    [
      "evidence_id",
      "assignment_id",
      "wave_id",
      "file_id",
      "status",
      "updated_at",
    ],
    ...receipts.flatMap((r) =>
      r.evidenceIds.map((e) => [
        e,
        r.assignmentId,
        r.waveId,
        r.fileId,
        status,
        new Date(LATER + 120_000).toISOString(),
      ]),
    ),
    ...extra,
  ];
  const prevRow: RegisterRow = {
    row: 2,
    evidenceId: "EV-old",
    assignmentId: "W-000-A1",
    waveId: "W-000",
    fileId: "SyntheticHubOld0000",
    status: "integrated",
    updatedAt: new Date(T0).toISOString(),
  };

  type GateCase = {
    name: string;
    open: boolean;
    kinds: string[];
    values?: (r: DeliveryReceipt[]) => string[][];
    previous?: RegisterRow[];
    fail?: "403";
  };
  const cases: GateCase[] = [
    { name: "open", open: true, kinds: [] },
    {
      name: "register missing a row",
      open: false,
      kinds: ["missing"],
      values: () => rows([]),
    },
    {
      name: "register stale (status not integrated)",
      open: false,
      kinds: ["stale"],
      values: (r) => rows(r, "draft"),
    },
    {
      name: "history removed",
      open: false,
      kinds: ["history_removed"],
      previous: [prevRow],
    },
    {
      name: "library row outside the library",
      open: false,
      kinds: ["library_missing"],
      values: (r) => rows(r, "library"),
    },
    {
      name: "register unreadable (denied)",
      open: false,
      kinds: ["access_denied"],
      fail: "403",
    },
  ];

  for (const c of cases) {
    it(`${c.name}: same open/closed, problems and snapshot`, async () => {
      const w = await world();
      const a = assignment(w, "a", 1);
      const check = await direct(w, { t: "a", a, fileId: deliver(w, a) });
      if (check.status !== "verified")
        throw new Error("fixture did not verify");
      const receipts = [check.receipt];
      w.sheets.a.values = c.values ? c.values(receipts) : rows(receipts);
      if (c.fail) w.sheets.a.failure = c.fail;
      const common = {
        waveId: WAVE,
        receipts,
        requiredAssignmentIds: [a.assignmentId],
        requireContentVerification: true,
        ...(c.previous && { previousSnapshot: c.previous }),
      };
      const want: GateResult = await runRegisterGate({
        ...common,
        projectId: "prj-a",
        drive: w.projects.a.drive,
        sheets: w.sheets.a,
        drivePort: w.ports.a,
      });
      const got = await (await w.hub.verifier("prj-a")).runRegisterGate(common);
      expect(want.open).toBe(c.open);
      expect(want.problems.map((p) => p.kind)).toEqual(c.kinds);
      expect(
        norm({
          open: got.open,
          problems: got.problems,
          snapshot: got.snapshot,
        }),
      ).toEqual(
        norm({
          open: want.open,
          problems: want.problems,
          snapshot: want.snapshot,
        }),
      );
      expect(got.scope.status).toBe("in_scope");
    });
  }
});

describe("withdraw(receiptId)", () => {
  async function twoProjectsSharingEvidence() {
    const w = await world();
    const a = assignment(w, "a", 1, ["EV-shared"]);
    const b = assignment(w, "b", 1, ["EV-shared"]);
    const ra = await (
      await w.hub.verifier("prj-a")
    ).verifyDelivery(hubInput(w, { t: "a", a, fileId: deliver(w, a) }));
    const vb = await w.hub.verifier("prj-b");
    const rb = await vb.verifyDelivery(
      hubInput(w, { t: "b", a: b, fileId: deliver(w, b) }),
    );
    expect(ra.verified && rb.verified).toBe(true);
    expect(rb.crossProjectDuplicates.map((d) => d.otherProjectId)).toEqual([
      "prj-a",
    ]);
    return { w, a, b, ra, rb, vb };
  }

  it("removes the receipt from cross-project duplicate detection and from the file index, locally", async () => {
    const { w, ra, vb, b } = await twoProjectsSharingEvidence();
    const receipt = ra.receipt!;
    expect(w.hub.ledger.lookupFile("prj-a", receipt.fileId)).toBeDefined();
    expect(await w.index.lookup("prj-a", receipt.fileId)).toBeDefined();
    expect(vb.waveContext().otherClaimedFiles).toContain(receipt.fileId);
    const reads = [
      w.ports.a.calls.length,
      w.ports.b.calls.length,
      w.sheets.a.calls.length,
      w.sheets.b.calls.length,
    ];

    expect(await w.hub.withdraw(receiptId(receipt))).toBe(true);

    // No Drive or Sheets request.
    expect([
      w.ports.a.calls.length,
      w.ports.b.calls.length,
      w.sheets.a.calls.length,
      w.sheets.b.calls.length,
    ]).toEqual(reads);
    expect(vb.crossProjectDuplicates()).toEqual([]);
    expect(vb.waveContext().otherClaimedFiles).not.toContain(receipt.fileId);
    expect(w.hub.ledger.receipts("prj-a")).toEqual([]);
    expect(w.hub.ledger.fileIndex("prj-a")).toEqual([]);
    expect(w.hub.ledger.lookupFile("prj-a", receipt.fileId)).toBeUndefined();
    expect(await w.index.lookup("prj-a", receipt.fileId)).toBeUndefined();
    expect(Object.keys(w.area)).toEqual([FILE_INDEX_KEY]);
    // B delivering again no longer meets a duplicate hold.
    const again = await vb.verifyDelivery(
      hubInput(w, { t: "b", a: b, now: NOW + 1 }),
    );
    expect(again.verified).toBe(true);
    expect(again.crossProjectDuplicates).toEqual([]);
    // Idempotent.
    expect(await w.hub.withdraw(receiptId(receipt))).toBe(false);
    expect(w.hub.ledger.receipts("prj-b")).toHaveLength(1);
  });

  it("an unknown receipt ID is a no-op", async () => {
    const { w, rb } = await twoProjectsSharingEvidence();
    const before = {
      a: w.hub.ledger.receipts("prj-a"),
      b: w.hub.ledger.receipts("prj-b"),
      area: structuredClone(w.area),
    };
    const reads = w.ports.a.calls.length + w.ports.b.calls.length;
    expect(await w.hub.withdraw("receipt-unknown")).toBe(false);
    expect(
      await w.hub.withdraw(receiptId({ ...rb.receipt!, verifiedAt: 1 })),
    ).toBe(false); // an older version of a held receipt
    expect({
      a: w.hub.ledger.receipts("prj-a"),
      b: w.hub.ledger.receipts("prj-b"),
      area: w.area,
    }).toEqual(before);
    expect(w.ports.a.calls.length + w.ports.b.calls.length).toBe(reads);
  });

  it("a withdrawn receipt is never treated as evidence: not admitted, not rechecked, closes the gate, not re-seeded", async () => {
    const { w, ra, a } = await twoProjectsSharingEvidence();
    const receipt = ra.receipt!;
    const va = await w.hub.verifier("prj-a");
    w.sheets.a.values = [
      [
        "evidence_id",
        "assignment_id",
        "wave_id",
        "file_id",
        "status",
        "updated_at",
      ],
      [
        "EV-shared",
        receipt.assignmentId,
        WAVE,
        receipt.fileId,
        "integrated",
        new Date(LATER + 120_000).toISOString(),
      ],
    ];
    const gateBefore = await va.runRegisterGate({
      waveId: WAVE,
      receipts: [receipt],
      requireContentVerification: true,
    });
    expect(gateBefore.open).toBe(true);
    expect(
      va.admit({
        waveId: WAVE,
        requiredAssignmentIds: [a.assignmentId],
        gate: gateBefore,
      }).admitted,
    ).toHaveLength(1);

    await w.hub.withdraw(receiptId(receipt));
    const reads = w.ports.a.calls.length;

    const adm = va.admit({
      waveId: WAVE,
      requiredAssignmentIds: [a.assignmentId],
      gate: gateBefore,
    });
    expect(adm.ok).toBe(false);
    expect(adm.admitted).toEqual([]);
    expect(adm.held.map((h) => h.reason)).toEqual(["no_receipt"]);

    const re = await va.recheckReceipt(receipt);
    expect(re.valid).toBe(false);
    expect(re.check).toMatchObject({
      status: "inaccessible",
      message: SCOPE_MESSAGES.withdrawn,
    });
    expect(w.ports.a.calls.length).toBe(reads); // refused without a Drive read

    const gate = await va.runRegisterGate({
      waveId: WAVE,
      receipts: [receipt],
      requireContentVerification: true,
      recheckInDrive: false,
    });
    expect(gate.open).toBe(false);
    expect(gate.problems).toContainEqual(
      expect.objectContaining({
        kind: "unverified_receipt",
        assignmentId: a.assignmentId,
      }),
    );

    // Re-seeding from stored receipts or re-recording the same receipt does not bring it back.
    w.hub.ledger.load("prj-a", [receipt]);
    w.hub.ledger.record("prj-a", receipt);
    expect(w.hub.ledger.receipts("prj-a")).toEqual([]);
    expect(w.hub.ledger.isWithdrawn(receiptId(receipt))).toBe(true);
    // A new verification of the same assignment (a new receipt) counts again.
    const fresh = await va.verifyDelivery(
      hubInput(w, { t: "a", a, now: NOW + 1 }),
    );
    expect(fresh.verified).toBe(true);
    expect(w.hub.ledger.receipts("prj-a")).toHaveLength(1);
  });

  it("the ledger forgets the oldest withdrawn IDs past its bound", () => {
    const ledger = createReceiptLedger({ maxWithdrawn: 2 });
    for (const n of [1, 2, 3]) ledger.withdraw(`receipt-${n}`);
    expect([1, 2, 3].map((n) => ledger.isWithdrawn(`receipt-${n}`))).toEqual([
      false,
      true,
      true,
    ]);
  });
});

describe("admit is local and fails closed with a reason", () => {
  it("reads no Google data (no Drive, Sheets or account lookup) and holds each failure with a reason", async () => {
    const w = await world({
      profiles: {
        a: {
          accountId: "synthetic-account-a",
          deliveryPolicy: {
            maxAgeDays: 1,
            requiredDeliverables: [{ kind: "document", name: "Synthesis" }],
          },
        },
      },
    });
    w.account.a = "synthetic-account-a";
    const a = assignment(w, "a", 1);
    const ok = await (
      await w.hub.verifier("prj-a")
    ).verifyDelivery(hubInput(w, { t: "a", a, fileId: deliver(w, a) }));
    expect(ok.verified).toBe(true);

    const accountLookup = vi.fn(() => "synthetic-account-a");
    const poison = () => {
      throw new Error("admit must not read Google data");
    };
    const poisonPorts: ProjectPorts = {
      drive: { fileMeta: poison, listFolder: poison, readText: poison },
      sheets: { getValues: poison },
    };
    const hub = createVerificationHub({
      entries: () =>
        (["a", "b"] as const).map((t) => ({
          project: w.projects[t],
          profile: normalizeProfile(
            {
              projectId: `prj-${t}`,
              ...(t === "a" && {
                accountId: "synthetic-account-a",
                deliveryPolicy: {
                  maxAgeDays: 1,
                  requiredDeliverables: [
                    { kind: "document" as const, name: "Synthesis" },
                  ],
                },
              }),
            },
            T0,
          ),
        })),
      portsFor: () => poisonPorts,
      currentAccountId: accountLookup,
      ledger: w.hub.ledger,
      now: () => NOW,
    });
    const v = await hub.verifier("prj-a");

    const noGate = v.admit({
      waveId: WAVE,
      requiredAssignmentIds: [a.assignmentId, "W-001-A2"],
    });
    expect(noGate.ok).toBe(false);
    expect(noGate.held.map((h) => h.reason).sort()).toEqual([
      "deliverable_missing",
      "no_receipt",
      "register_closed",
    ]);
    for (const h of noGate.held) expect(h.message).toEqual(expect.any(String));

    const closed = v.admit({
      waveId: WAVE,
      gate: { open: false, problems: [], snapshot: [] },
    });
    expect(closed.held.map((h) => h.reason)).toContain("register_closed");

    const noRow = v.admit({
      waveId: WAVE,
      gate: { open: true, problems: [], snapshot: [] },
    });
    expect(noRow.held.map((h) => h.reason)).toContain("no_register_row");

    const draft = v.admit({
      waveId: WAVE,
      gate: {
        open: true,
        problems: [],
        snapshot: [
          {
            row: 2,
            evidenceId: "EV-a1",
            assignmentId: a.assignmentId,
            waveId: WAVE,
            fileId: ok.receipt!.fileId,
            status: "draft",
            updatedAt: new Date(NOW).toISOString(),
          },
        ],
      },
    });
    expect(draft.held.map((h) => h.reason)).toContain("status_not_admitted");

    const late = createVerificationHub({
      entries: () => [
        {
          project: w.projects.a,
          profile: normalizeProfile(
            { projectId: "prj-a", deliveryPolicy: { maxAgeDays: 1 } },
            T0,
          ),
        },
      ],
      portsFor: () => poisonPorts,
      ledger: w.hub.ledger,
      now: () => NOW + 3 * 86_400_000,
    });
    expect(
      (await late.verifier("prj-a"))
        .admit({
          waveId: WAVE,
          gate: { open: true, problems: [], snapshot: [] },
        })
        .held.map((h) => h.reason),
    ).toEqual(["expired"]);

    expect(accountLookup).not.toHaveBeenCalled();
  });
});

describe("privacy of withdraw", () => {
  it("keeps file, folder, sheet and account IDs out of messages, errors and logs (canary IDs)", async () => {
    const canaryRoot = j(CANARY_ID, "Root");
    const canaryFile = j(CANARY_ID, "File");
    const canarySheet = j(CANARY_ID, "Sheet");
    const consoleSpies = (
      ["log", "info", "warn", "error", "debug"] as const
    ).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const w = await world({
      drive: {
        a: { folderId: canaryRoot, registerSpreadsheetId: canarySheet },
      },
    });
    const a = assignment(w, "a", 1);
    deliver(w, a, { id: canaryFile });
    const va = await w.hub.verifier("prj-a");
    const r = await va.verifyDelivery(
      hubInput(w, {
        t: "a",
        a,
        fileId: canaryFile,
        claimed: [j(CANARY_ID, "Other")],
      }),
    );
    expect(r.verified).toBe(true);
    const texts: string[] = [];
    texts.push(
      String(await w.hub.withdraw(receiptId(r.receipt!))),
      String(await w.hub.withdraw(j("unknown-", CANARY_ID))),
    );
    const re = await va.recheckReceipt(r.receipt!);
    texts.push(
      "message" in re.check ? re.check.message : "",
      ...re.policyProblems,
      re.scope.message ?? "",
    );
    const gate = await va.runRegisterGate({
      waveId: WAVE,
      receipts: [r.receipt!],
      requireContentVerification: true,
      recheckInDrive: false,
    });
    texts.push(...gate.problems.map((p) => p.message));
    texts.push(
      ...va
        .admit({ waveId: WAVE, requiredAssignmentIds: [a.assignmentId] })
        .held.map((h) => h.message),
    );
    // A duplicate the loop already claims: the rejection message is redacted too.
    const dup = await va.verifyDelivery(
      hubInput(w, {
        t: "a",
        a: assignment(w, "a", 2),
        fileId: canaryFile,
        claimed: [canaryFile],
        now: NOW + 1,
      }),
    );
    texts.push("message" in dup.check ? dup.check.message : "");
    expect(texts.length).toBeGreaterThan(5);
    for (const t of texts)
      for (const c of [CANARY_ID, canaryRoot, canaryFile, canarySheet])
        expect(t).not.toContain(c);
    for (const s of consoleSpies) expect(s).not.toHaveBeenCalled();
  });
});
