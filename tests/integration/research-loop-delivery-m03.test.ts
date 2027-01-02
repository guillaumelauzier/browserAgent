/**
 * M03 delivery (Gemini 21–30, Perplexity 30–38; #33 #34 #37 #38): free-text
 * Drive references, reported blockers, duplicates, research package
 * completeness and owner reconciliation of misplaced files, on the
 * researcher-pool loop. "Next" is never sent while any of them is open.
 *
 * Synthetic only: fake chat pages, fake Drive (fictional `fixture…` IDs), fake
 * Sheets. Fixture-certified; live NOT executed.
 */
import { describe, expect, it } from 'vitest';
import { SHEET_MIME } from '../../src/research/orchestration/deliveryHolds';
import { FOLDER_ID } from '../orchestrationFixtures';
import type { Scripted } from './loopFakes';
import { pool } from './poolHarness';

type Pool = Awaited<ReturnType<typeof pool>>;
interface Task {
  assignmentId: string;
  file: string;
  waveId: string;
  evidence: string[];
}

const docUrl = (id: string) => `https://docs.google.com/document/d/${id}/edit`;
const sheetUrl = (id: string) => `https://docs.google.com/spreadsheets/d/${id}/edit#gid=0`;
const body = (t: Task) => `Report for ${t.assignmentId}. Evidence ${t.evidence.join(' ')}. ` + 'Synthetic findings. '.repeat(20);
const OTHER = 'fixtureScratchFolder01';

async function setup(opts: { parts?: Record<string, unknown>; integrate?: boolean } = {}) {
  const s = await pool({ perplexity: 1, gemini: 1, tag: 'm03', ...(opts.integrate === false && { integrate: false }) });
  s.drive.nodes.get(FOLDER_ID)!.name = 'Fixture research folder';
  s.drive.folder(OTHER, undefined, 'Scratch');
  if (opts.parts) {
    s.world.conv(s.coord).respond = (text) => {
      const r = s.coordinatorScript(text);
      if (!r || !r.text.includes('research_assignments')) return r;
      const json = JSON.parse(r.text.slice('```json\n'.length, -'\n```'.length)) as { assignments: Record<string, unknown>[] };
      json.assignments = json.assignments.map((a) => ({ ...a, ...opts.parts }));
      return { ...r, text: '```json\n' + JSON.stringify(json) + '\n```' };
    };
  }
  await s.engine.linkRegistry(s.id, s.rp.id);
  return s;
}

/** Each researcher answers with `fn` (prose, no JSON receipt unless `fn` adds one). */
function researchers(s: Pool, fn: (t: Task, agentId: string, index: number) => Scripted) {
  for (const [i, r] of s.rp.researchers.entries()) {
    s.convs.get(r.id)!.respond = (text) => {
      s.drive.now = s.clock.t;
      const t: Task = {
        assignmentId: text.match(/\[Assignment (\S+)/)![1]!,
        file: text.match(/named exactly "([^"]+)"/)![1]!,
        waveId: text.match(/wave (W-\d+)/)![1]!,
        evidence: (text.match(/evidence IDs ([^ ]+(?:, [^ ]+)*) in the document/)?.[1] ?? '').split(', ').filter(Boolean),
      };
      return { polls: 2, ...fn(t, r.id, i) };
    };
  }
}

const assignments = async (s: Pool) => (await s.engine.view(s.id)).assignments.filter((a) => a.v2).sort((x, y) => x.v2!.assignmentId.localeCompare(y.v2!.assignmentId));

/** Steps until every assignment left the research phase (replied and checked at least once). */
async function settle(s: Pool, n = 40) {
  await s.engine.start(s.id);
  for (let i = 0; i < n; i++) {
    await s.step();
    const list = await assignments(s);
    if (list.length && list.every((a) => a.verification.attempts > 0 || a.status === 'manual_intervention' || a.status === 'completed')) break;
  }
  await s.step(5);
}

/** "Next" was sent once (the first wave) and cannot be requested now. */
async function nextHeld(s: Pool) {
  await s.step(10);
  expect(s.nexts).toHaveLength(1);
  await expect(s.engine.requestNext(s.id)).rejects.toThrow();
  expect(s.nexts).toHaveLength(1);
}

const ID_LIKE = /fixture(?:Doc|Scratch)[A-Za-z0-9]*|1[A-Za-z0-9_-]{20,}/;

describe('M03 delivery: free-text Drive references', () => {
  it('accepts a Drive link in prose (or in the response anchors) only after the independent Drive check', async () => {
    const s = await setup();
    researchers(s, (t, _agent, i) => {
      const id = s.drive.doc(t.file, FOLDER_ID, body(t));
      // Researcher 1 writes the URL in its text; researcher 2 only links it (the page's anchors).
      return i === 0 ? { text: `Done. I created the report here: ${docUrl(id)}.` } : { text: 'Done. The report is in the shared folder (link below).', links: [{ href: docUrl(id), text: 'Report' }] };
    });
    await s.engine.start(s.id);
    const p = await s.until((x) => x.status === 'awaiting_user' && x.phase === 'ready');
    expect(p.blockedReason).toMatch(/Round complete/);
    for (const a of await assignments(s)) {
      expect(a.status).toBe('completed');
      expect(a.v2!.report).toMatchObject({ source: 'free_text', status: 'other' });
      expect(a.v2!.receipt).toMatchObject({ method: 'drive_api', content: 'checked' });
    }
    const v = await s.engine.view(s.id);
    expect(v.events.some((e) => /A link is only a pointer/.test(e.message))).toBe(true);
    expect(v.turns.find((t) => t.researcherId === s.rp.researchers[1]!.id)?.replyLinks).toHaveLength(1);
  });

  it('holds a completed reply whose link points at a file that does not exist', async () => {
    const s = await setup();
    researchers(s, (t, _a, i) => (i === 0 ? { text: `All done: ${docUrl('fixtureDocDoesNotExist01')}` } : { text: `Done: ${docUrl(s.drive.doc(t.file, FOLDER_ID, body(t)))}` }));
    await settle(s);
    const [a1, a2] = await assignments(s);
    expect(a1!.status).not.toBe('completed');
    expect(a1!.artifact).toBeUndefined();
    expect(a1!.verification.lastMessage).toMatch(/was not found or is inaccessible to this account/);
    expect(a2!.status).toBe('completed');
    await nextHeld(s);
  });

  it('never accepts a false completion claim without a link or a file', async () => {
    const s = await setup();
    researchers(s, (t, _a, i) => (i === 0 ? { text: 'I have created the Google Doc in your folder and the research is complete.' } : { text: `Done: ${docUrl(s.drive.doc(t.file, FOLDER_ID, body(t)))}` }));
    await settle(s);
    const [a1] = await assignments(s);
    expect(a1!.status).toBe('waiting_for_publication');
    expect(a1!.deliveryHold).toBeUndefined();
    expect(a1!.verification.lastMessage).toMatch(/No document for W-001-A1/);
    await nextHeld(s);
  });

  it('ignores a contradictory structured receipt and advances only after the assigned document exists in Drive', async () => {
    const s = await setup();
    let task: Task | undefined;
    researchers(s, (t, agentId, i) => {
      if (i !== 0) return { text: `Done: ${docUrl(s.drive.doc(t.file, FOLDER_ID, body(t)))}` };
      task = t;
      const wrong = s.drive.doc(t.file, OTHER, body(t));
      const competing = s.drive.doc('Different synthetic document', FOLDER_ID, 'Unrelated synthetic findings.'.repeat(20));
      return { text: JSON.stringify({ type: 'delivery_receipt', assignment_id: t.assignmentId, agent_id: agentId, wave_id: t.waveId,
        status: 'published', file_id: wrong, drive_url: docUrl(competing) }) };
    });
    await settle(s);
    const [held, finished] = await assignments(s);
    expect(held).toMatchObject({ status: 'waiting_for_publication' });
    expect(held!.artifact).toBeUndefined();
    expect(held!.deliveryHold).toBeUndefined();
    expect(held!.v2!.report).toBeUndefined();
    expect(finished!.status).toBe('completed');
    await nextHeld(s);
    s.drive.now = s.clock.t;
    const id = s.drive.doc(task!.file, FOLDER_ID, body(task!));
    await s.until((p) => p.status === 'awaiting_user' && p.phase === 'ready');
    expect((await assignments(s))[0]).toMatchObject({ status: 'completed', artifact: { fileId: id } });
  });

  it('holds a reported delivery blocker (FR) for the owner and sends nothing', async () => {
    const s = await setup();
    researchers(s, (t, _a, i) => (i === 0 ? { text: "Je n'ai pas pu créer le document : je n'ai pas accès à votre dossier Google Drive." } : { text: `Done: ${docUrl(s.drive.doc(t.file, FOLDER_ID, body(t)))}` }));
    await settle(s);
    const [a1] = await assignments(s);
    expect(a1!.status).toBe('manual_intervention');
    expect(a1!.deliveryHold).toMatchObject({ kind: 'blocker' });
    expect(a1!.deliveryHold!.message).toMatch(/Je n'ai pas pu créer/);
    expect(a1!.verification.attempts).toBe(0);
    const before = s.world.userTexts(s.rp.researchers[0]!.conversationUrl!).length;
    await nextHeld(s);
    expect(s.world.userTexts(s.rp.researchers[0]!.conversationUrl!)).toHaveLength(before);
  });
});

describe('M03 delivery: misplaced files (owner reconciliation)', () => {
  it('holds a file created outside the folder; the owner moves it, rechecks, and it is accepted', async () => {
    const s = await setup();
    let misplaced = '';
    researchers(s, (t, _a, i) => {
      const id = s.drive.doc(t.file, i === 0 ? OTHER : FOLDER_ID, body(t));
      if (i === 0) misplaced = id;
      return { text: `Report: ${docUrl(id)}` };
    });
    await settle(s);
    let [a1] = await assignments(s);
    expect(a1!.status).toBe('manual_intervention');
    expect(a1!.artifact).toBeUndefined();
    expect(a1!.deliveryHold).toMatchObject({ kind: 'misplaced', misplaced: { fileName: 'W-001-A1-Report', currentParentName: 'Scratch', expectedFolderName: 'Fixture research folder', fileId: misplaced } });
    expect(a1!.deliveryHold!.instructions).toMatch(/^Move file 'W-001-A1-Report' into folder 'Fixture research folder' in Google Drive, then click "Recheck Drive"/);
    // Names only in what the owner sees and in the timeline.
    expect(a1!.error).not.toMatch(ID_LIKE);
    const v = await s.engine.view(s.id);
    for (const e of v.events.filter((x) => x.assignmentId === a1!.id && x.level === 'warning')) expect(e.message).not.toMatch(ID_LIKE);
    // No automatic polling, never moved by the extension, "Next" held.
    const attempts = a1!.verification.attempts;
    await nextHeld(s);
    expect((await assignments(s))[0]!.verification.attempts).toBe(attempts);
    expect(s.drive.nodes.get(misplaced)!.parents).toEqual([OTHER]);

    // The owner moves it in Drive, then clicks Recheck.
    s.drive.move(misplaced, FOLDER_ID);
    await s.engine.verifyNow(s.id);
    await s.until((x) => x.phase === 'ready');
    [a1] = await assignments(s);
    expect(a1!.status).toBe('completed');
    expect(a1!.deliveryHold).toBeUndefined();
    expect(a1!.reconciled).toMatchObject({ by: 'owner', fileName: 'W-001-A1-Report', expectedFolderName: 'Fixture research folder' });
    expect(a1!.v2!.receipt!.fileId).toBe(misplaced);
    expect(s.drive.calls.every((c) => /^(fileMeta|listFolder|readText):/.test(c))).toBe(true);
  });
});

describe('M03 delivery: duplicates and package completeness', () => {
  it('holds two candidate files for one assignment until one remains', async () => {
    const s = await setup();
    let extra = '';
    researchers(s, (t, _a, i) => {
      const id = s.drive.doc(t.file, FOLDER_ID, body(t));
      if (i === 0) extra = s.drive.doc(t.file, FOLDER_ID, body(t) + ' second copy');
      return { text: `Report: ${docUrl(id)}` };
    });
    await settle(s);
    let [a1] = await assignments(s);
    expect(a1!.deliveryHold).toMatchObject({ kind: 'duplicate' });
    expect(a1!.deliveryHold!.message).toMatch(/1 other document\(s\) in the assignment folder/);
    await nextHeld(s);
    s.drive.trash(extra);
    await s.engine.verifyNow(s.id);
    await s.until((x) => x.phase === 'ready');
    [a1] = await assignments(s);
    expect(a1!.status).toBe('completed');
  });

  it('holds a package whose evidence-log Sheet is missing; the prompt asked for it', async () => {
    const s = await setup({ parts: { evidence_log: { name_contains: 'Evidence Log', min_rows: 3 } } });
    researchers(s, (t) => ({ text: `Report: ${docUrl(s.drive.doc(t.file, FOLDER_ID, body(t)))}` }));
    await settle(s);
    expect(s.prompts(s.rp.researchers[0]!.id)[0]).toMatch(/a Google Sheet whose name contains "Evidence Log" \(the evidence log\) with at least 3 data rows/);
    for (const a of await assignments(s)) {
      expect(a.status).toBe('manual_intervention');
      expect(a.deliveryHold).toMatchObject({ kind: 'incomplete' });
      expect(a.deliveryHold!.message).toMatch(/the evidence log is missing/);
      expect(a.artifact).toBeUndefined();
    }
    await nextHeld(s);
  });

  it('holds an evidence log with too few rows, then accepts it once complete', async () => {
    const s = await setup({ parts: { evidence_log: { name_contains: 'Evidence Log', min_rows: 3 } } });
    const sheets: string[] = [];
    researchers(s, (t) => {
      const doc = s.drive.doc(t.file, FOLDER_ID, body(t));
      const sheet = s.drive.doc(`${t.assignmentId} Evidence Log`, FOLDER_ID, '', { mimeType: SHEET_MIME });
      sheets.push(sheet);
      s.sheet.sheets.set(sheet, [['evidence_id', 'assignment_id', 'source'], ['EV-1', t.assignmentId, 'synthetic'], ['EV-2', t.assignmentId, 'synthetic']]);
      return { text: `Report: ${docUrl(doc)}\nEvidence log: ${sheetUrl(sheet)}` };
    });
    await settle(s);
    for (const a of await assignments(s)) {
      expect(a.deliveryHold).toMatchObject({ kind: 'incomplete' });
      expect(a.deliveryHold!.message).toMatch(/has 2 data row\(s\); at least 3 expected/);
    }
    await nextHeld(s);
    for (const id of sheets) s.sheet.sheets.get(id)!.push(['EV-3', 'W-001-A1', 'synthetic']);
    await s.engine.verifyNow(s.id);
    await s.until((x) => x.phase === 'ready');
    for (const a of await assignments(s)) {
      expect(a.status).toBe('completed');
      expect(a.v2!.package!.parts).toEqual([expect.objectContaining({ kind: 'sheet', role: 'evidence_log', rows: 3 })]);
    }
  });

  it('accepts multiple deliverables in one wave across two researchers, then the register gate still decides', async () => {
    const s = await setup({ parts: { required_deliverables: [{ kind: 'sheet', name_contains: 'Evidence Log', min_rows: 2, role: 'evidence_log' }, { kind: 'doc', name_contains: 'Sources' }] } });
    researchers(s, (t) => {
      const doc = s.drive.doc(t.file, FOLDER_ID, body(t));
      const src = s.drive.doc(`${t.assignmentId} Sources`, FOLDER_ID, `Sources for ${t.assignmentId}.`);
      const sheet = s.drive.doc(`${t.assignmentId} Evidence Log`, FOLDER_ID, '', { mimeType: SHEET_MIME });
      s.sheet.sheets.set(sheet, [['evidence_id', 'assignment_id'], ['EV-1', t.assignmentId], ['EV-2', t.assignmentId]]);
      return { text: `Findings ${docUrl(doc)}, sources ${docUrl(src)}, evidence ${sheetUrl(sheet)}` };
    });
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'ready');
    const list = await assignments(s);
    const parts = list.flatMap((a) => a.v2!.package!.parts.map((x) => x.fileId));
    expect(new Set(parts).size).toBe(4);
    for (const a of list) {
      expect(a.status).toBe('completed');
      expect(a.v2!.package!.parts.map((x) => x.kind).sort()).toEqual(['doc', 'sheet']);
    }
    expect((await s.repo.detail(s.id))!.rounds.at(-1)!.wave!.gate!.open).toBe(true);
    // Package sheets are read with getValues only; the register is unchanged by the package check.
    expect(s.sheet.calls.every((c) => c.startsWith('getValues:'))).toBe(true);
  });

  it('a complete package still needs the master register before "Next"', async () => {
    const s = await setup({ integrate: false, parts: { evidence_log: true } });
    researchers(s, (t) => {
      const doc = s.drive.doc(t.file, FOLDER_ID, body(t));
      const sheet = s.drive.doc(`${t.assignmentId} Evidence Log`, FOLDER_ID, '', { mimeType: SHEET_MIME });
      s.sheet.sheets.set(sheet, [['evidence_id'], [`${t.assignmentId}-EV`]]);
      return { text: `Report ${docUrl(doc)} and log ${sheetUrl(sheet)}` };
    });
    await s.engine.start(s.id);
    const p = await s.until((x) => x.status === 'awaiting_user' && x.phase === 'reconciling');
    expect(p.blockedReason).toMatch(/master register does not record wave W-001/);
    for (const a of await assignments(s)) expect(a.status).toBe('completed');
    await expect(s.engine.requestNext(s.id)).rejects.toThrow(/master register/);
    expect(s.nexts).toHaveLength(1);
  });
});
