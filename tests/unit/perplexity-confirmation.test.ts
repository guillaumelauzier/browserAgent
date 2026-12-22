/**
 * Perplexity confirmation intelligence (Milestone 03, #33): the operation
 * parser and the owner policy (default ask; opt-in auto_exact answers once,
 * only on an exact match with the approved assignment). Synthetic phrasing
 * only, approximating the public UI; not live-verified.
 */
import { CHAT_SIGNAL_BOUNDS } from '../../src/research/orchestration/adapters/notices';
import { describe, expect, it } from 'vitest';
import { parseProviderOperation } from '../../src/research/orchestration/adapters/providerOperation';
import { approvedOperation, decideConfirmation, expectedKind, normalizePolicy, type ConfirmationInput } from '../../src/research/loop/confirmationPolicy';
import { confirmationFingerprint } from '../../src/research/loop/dispatch';
import { replyHold } from '../../src/research/loop/sessionAttention';

const FOLDER = '1SyntheticFolderAbCdEf';
const LINK = `https://drive.google.com/drive/folders/${FOLDER}`;

describe('parseProviderOperation: synthetic phrasing variants', () => {
  const cases: [string, Partial<ReturnType<typeof parseProviderOperation>>][] = [
    [`Shall I create the Google Doc "W-001-A1-Report" in the folder "Synthetic Research" for assignment ID: W-001-A1? (yes/no)`, { kind: 'create_doc', filename: 'W-001-A1-Report', folder: { name: 'Synthetic Research' }, ids: ['W-001-A1'], deliverables: 1, unauthorized: [] }],
    [`I'm ready to create a Google Sheet named “SYN-002 Data” in your Drive folder ${LINK}. Research ID: SYN-002. Confirm?`, { kind: 'create_sheet', filename: 'SYN-002 Data', folder: { id: FOLDER }, ids: ['SYN-002'], deliverables: 1 }],
    [`Do you want me to save the report as SYN-003-Report.docx in the "Synthetic" folder?`, { kind: 'create_doc', filename: 'SYN-003-Report.docx', folder: { name: 'Synthetic' } }],
    [`Voulez-vous que je crée le document « SYN-004 Rapport » dans le dossier « Recherche » ? (oui/non)`, { kind: 'create_doc', filename: 'SYN-004 Rapport', folder: { name: 'Recherche' } }],
    [`Soll ich das Dokument „SYN-005 Bericht“ im Ordner „Forschung“ erstellen? (ja/nein)`, { kind: 'create_doc', filename: 'SYN-005 Bericht', folder: { name: 'Forschung' } }],
    [`¿Quieres que cree la hoja de cálculo "SYN-006 Datos" en la carpeta "Investigación"? (sí/no)`, { kind: 'create_sheet', filename: 'SYN-006 Datos', folder: { name: 'Investigación' } }],
    [`Create the file "notes" in folder Research/Wave 1?`, { kind: 'create_file', filename: 'notes', folder: { name: 'Research/Wave 1' } }],
    [`Should I create a Google Doc "A" and a Google Sheet "B"?`, { kind: 'unknown', deliverables: 2 }],
    [`Shall I create two documents for this research?`, { deliverables: 2 }],
    [`Shall I delete the old Google Doc "SYN-007-Report" and create a new one?`, { unauthorized: ['delete'] }],
    [`Shall I create the Google Doc "SYN-008" and share it with your team?`, { kind: 'create_doc', unauthorized: ['share'] }],
    [`Should I move "SYN-009-Report" to the folder "Archive"?`, { kind: 'unknown', unauthorized: ['move'] }],
    [`Should I overwrite the existing Google Doc "SYN-010"?`, { unauthorized: ['overwrite'] }],
    [`To continue, upgrade to Pro. Proceed?`, { kind: 'unknown', unauthorized: ['payment'] }],
    [`Should I publish the Google Doc "SYN-011" to the web?`, { unauthorized: ['publish'] }],
    [`Shall I proceed?`, { kind: 'unknown', deliverables: 1, ids: [] }],
  ];
  it.each(cases)('%s', (text, want) => {
    expect(parseProviderOperation(text)).toMatchObject(want);
  });

  it('a filename that contains an operation word is not read as that operation', () => {
    expect(parseProviderOperation('Create the Google Doc "Delete-and-Share Log" in folder "Synthetic"?').unauthorized).toEqual([]);
  });

  it('labelled IDs need a digit; plain words after "task:" are not IDs', () => {
    expect(parseProviderOperation('Task: create the Google Doc "X". Research ID: SYN-012, assignment id A-3.').ids).toEqual(['SYN-012', 'A-3']);
  });

  it('is bounded: only the first 2,000 characters are read', () => {
    const op = parseProviderOperation(`${'x '.repeat(5_000)} Create the Google Doc "late"?`);
    expect(op.raw.length).toBe(2_000);
    expect(op.filename).toBeUndefined();
  });

  it('fingerprints ignore case and spacing but not the operation', () => {
    const a = parseProviderOperation('Create the Google Doc "SYN-1 Report" in folder "F"? Research ID: SYN-1');
    const b = parseProviderOperation('Create the Google Doc "syn-1  report" in folder "f"?  research id: SYN-1');
    const c = parseProviderOperation('Create the Google Sheet "SYN-1 Report" in folder "F"? Research ID: SYN-1');
    expect(confirmationFingerprint(a)).toBe(confirmationFingerprint(b));
    expect(confirmationFingerprint(a)).not.toBe(confirmationFingerprint(c));
  });
});

const assignment = { deliverables: ['One Google Doc report'], expectedFile: 'W-001-A1-Report', driveFolderId: FOLDER, researchId: 'W-001', v2: { assignmentId: 'W-001-A1', waveId: 'W-001' } } as never;
const exactText = `Shall I create the Google Doc "W-001-A1-Report" in the folder ${LINK} for assignment W-001-A1?`;
const base = (over: Partial<ConfirmationInput> = {}, text = exactText, options = ['Yes', 'No']): ConfirmationInput => ({
  confirmation: { text, options, via: 'buttons' },
  platform: 'perplexity',
  policy: { mode: 'auto_exact', changedAt: 1 },
  ledger: [],
  ...over,
  approved: 'approved' in over ? over.approved : approvedOperation(assignment, over.policy),
});

describe('decideConfirmation: policy matrix', () => {
  it('exact match under auto_exact: answer once with the single affirmative button', () => {
    const d = decideConfirmation(base());
    expect(d.action).toBe('answer');
    expect(d.action === 'answer' && d.answer).toBe('Yes');
    expect(d.review.checks.every((c) => c.ok)).toBe(true);
  });

  it('default policy (absent) and explicit ask: always hold, even on an exact match', () => {
    const { policy: _p, ...noPolicy } = base();
    expect(decideConfirmation(noPolicy).action).toBe('hold');
    expect(decideConfirmation(base({ policy: { mode: 'ask', changedAt: 1 } })).action).toBe('hold');
  });

  it('a request too long to be read in full always waits: it may say more after the cut', () => {
    const page = `${exactText} ${'Synthetic detail. '.repeat(200)}`.slice(0, CHAT_SIGNAL_BOUNDS.confirmationChars);
    expect(decideConfirmation(base({}, page.slice(0, -1))).action).toBe('answer');
    const d = decideConfirmation(base({}, page));
    expect(d.action).toBe('hold');
    expect(d.review.checks.find((c) => c.field === 'operation')).toMatchObject({ ok: false, detail: 'The request is too long to be read in full.' });
  });

  const holds: [string, ConfirmationInput, RegExp][] = [
    ['another file type', base({}, exactText.replace('Google Doc', 'Google Sheet')), /expects a Google Doc/],
    ['another filename', base({}, exactText.replace('W-001-A1-Report', 'W-001-A1-Report v2')), /not the expected file/],
    ['a filename that only contains the expected one', base({}, exactText.replace('"W-001-A1-Report"', '"Copy of W-001-A1-Report"')), /not the expected file/],
    ['another folder ID', base({}, exactText.replace(FOLDER, '1OtherFolderZzYyXxWw')), /not the authorized project folder/],
    ['a folder named only, no name in the policy', base({}, exactText.replace(LINK, '"Research"')), /named "Research" only/],
    ['a different folder name than the policy', base({ policy: { mode: 'auto_exact', folderName: 'Synthetic', changedAt: 1 } }, exactText.replace(LINK, '"Research"')), /is not the folder "Synthetic"/],
    ['no folder', base({}, 'Shall I create the Google Doc "W-001-A1-Report" for assignment W-001-A1?'), /No destination folder/],
    ['no filename', base({}, `Shall I create a Google Doc in the folder ${LINK} for assignment W-001-A1?`), /No filename/],
    ['no research ID', base({}, `Shall I create the Google Doc "W-001-A1-Report" in the folder ${LINK}?`), /No research or assignment ID/],
    ['a foreign ID', base({}, `${exactText} Research ID: W-999`), /another ID: W-999/],
    ['multiple deliverables', base({}, `Shall I create the Google Doc "W-001-A1-Report" and a Google Sheet in the folder ${LINK} for assignment W-001-A1?`), /2 or more deliverables/],
    ['unauthorized: delete', base({}, `${exactText.replace('?', '')} and delete the draft?`), /mentions: delete/],
    ['unauthorized: share', base({}, `${exactText.replace('?', '')} and share it with the team?`), /mentions: share/],
    ['unauthorized: move', base({}, `Shall I move "W-001-A1-Report" to the folder ${LINK} for assignment W-001-A1?`), /mentions: move/],
    ['unknown kind', base({}, 'Shall I proceed with assignment W-001-A1?'), /could not be read/],
    ['a plain-text request (no button)', base({ confirmation: { text: exactText, options: ['yes', 'no'], via: 'text' } }), /never types "yes"/],
    ['no affirmative button', base({}, exactText, ['Cancel', 'Not now']), /No affirmative answer button/],
    ['several affirmative buttons', base({}, exactText, ['Yes', 'Create', 'No']), /Several affirmative buttons/],
    ['a repeated confirmation (same operation)', base({ ledger: [{ at: 1, fingerprint: confirmationFingerprint(parseProviderOperation(exactText)), turnId: 't', outcome: 'answered' }] }), /already answered once/],
    ['a second confirmation for the same assignment', base({ ledger: [{ at: 1, fingerprint: 'other', turnId: 't', outcome: 'answered' }] }), /second confirmation/],
    ['a ledger entry whose answer was unclear', base({ ledger: [{ at: 1, fingerprint: 'x', turnId: 't', outcome: 'answering' }] }), /second confirmation/],
    ['Gemini', base({ platform: 'gemini' }), /Only Perplexity/],
    ['no assignment', base({ approved: undefined }), /No approved assignment/],
  ];
  it.each(holds)('holds on %s', (_name, input, why) => {
    const d = decideConfirmation(input);
    expect(d.action).toBe('hold');
    expect(d.action === 'hold' && d.reasons.join(' ')).toMatch(why);
  });

  it('matches a folder by the name set in the policy (case and spacing aside)', () => {
    const d = decideConfirmation(base({ policy: { mode: 'auto_exact', folderName: 'Synthetic  Research', changedAt: 1 } }, exactText.replace(LINK, '"synthetic research"')));
    expect(d.action).toBe('answer');
  });

  describe('exact-mode assignments: a field the assignment does not define never matches', () => {
    const exactMode = (a: Record<string, unknown>) => approvedOperation(a as never);
    it.each([
      ['no expected file', { ...(assignment as object), expectedFile: '' }, /names no expected file/],
      ['no folder', { ...(assignment as object), driveFolderId: '' }, /names no authorized Drive folder/],
      ['no deliverable type', { ...(assignment as object), deliverables: [], expectedFile: 'W-001-A1-Report' }, /do not say Google Doc/],
      ['no IDs', { deliverables: ['Google Doc'], expectedFile: 'W-001-A1-Report', driveFolderId: FOLDER }, /has no research or assignment ID/],
    ])('%s → hold', (_n, a, why) => {
      const d = decideConfirmation(base({ approved: exactMode(a) }));
      expect(d.action).toBe('hold');
      expect(d.action === 'hold' && d.reasons.join(' ')).toMatch(why);
    });
    it('both sides unknown (no filename asked, none expected) is still a hold', () => {
      const d = decideConfirmation(base({ approved: exactMode({ researchId: 'W-001', deliverables: [] }) }, 'Shall I create a Google Doc for W-001?'));
      expect(d.action).toBe('hold');
      expect(d.review.checks.filter((c) => !c.ok).map((c) => c.field)).toEqual(expect.arrayContaining(['file_type', 'filename', 'folder']));
    });
  });
});

describe('assignment expectations', () => {
  it('reads the deliverable type only when it is unambiguous', () => {
    expect(expectedKind({ deliverables: ['Google Doc'], expectedFile: 'X' })).toBe('create_doc');
    expect(expectedKind({ deliverables: ['Spreadsheet of results'], expectedFile: 'X' })).toBe('create_sheet');
    expect(expectedKind({ deliverables: ['Doc', 'Sheet'], expectedFile: 'X' })).toBeUndefined();
    expect(expectedKind({ deliverables: ['Findings'], expectedFile: 'X' })).toBeUndefined();
  });
});

describe('replyHold with the policy context', () => {
  const ctx = { label: 'Perplexity', session: 'perplexity' as const };
  it('auto_exact exact match → confirm; the fallback attention carries the review', () => {
    const { confirmation, ...rest } = base();
    const d = replyHold({ confirmation, generating: false }, { ...ctx, confirmation: rest });
    expect(d.action).toBe('confirm');
    expect(d.action === 'confirm' && d.attention.review?.summary).toMatch(/create a Google Doc named "W-001-A1-Report"/);
  });
  it('ask → hold with the parsed operation in the message', () => {
    const { confirmation, ...rest } = base({ policy: { mode: 'ask', changedAt: 1 } });
    const d = replyHold({ confirmation, generating: false }, { ...ctx, confirmation: rest });
    expect(d.action).toBe('hold');
    expect(d.action === 'hold' && d.attention.message).toMatch(/Parsed operation: create a Google Doc named "W-001-A1-Report"/);
  });
  it('without a policy context (resume re-check) a confirmation always holds', () => {
    expect(replyHold({ confirmation: base().confirmation, generating: false }, ctx).action).toBe('hold');
  });
});

describe('normalizePolicy', () => {
  it('accepts ask/auto_exact and a bounded folder name; refuses anything else', () => {
    expect(normalizePolicy({ mode: 'auto_exact', folderName: '  Synthetic  ' }, 5)).toEqual({ mode: 'auto_exact', folderName: 'Synthetic', changedAt: 5 });
    expect(normalizePolicy({ mode: 'always_yes' }, 5)).toMatch(/must be/);
    expect(normalizePolicy({ mode: 'ask', folderName: 'x'.repeat(201) }, 5)).toMatch(/too long/);
  });
});
