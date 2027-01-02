// @vitest-environment node
/** Project worksheets for any approved destination set (#360). Synthetic data only. */
import { describe, expect, it } from 'vitest';
import { MAX_DESTINATIONS, planProjects, type Candidate, type DestinationSpec, type ProjectAccess } from '../../src/crm/distribution';
import { rowHash } from '../../src/crm/plan';
import { CrmSyncEngine } from '../../src/crm/sync';
import { CrmStore, memoryArea } from '../../src/crm/store';
import { AgentError } from '../../src/shared/types/results';
import type { CrmSchema } from '../../src/crm/schema';
import { FakeSheet, type FakeCell } from './crmFakes';

const SOURCE = 7;
const PROJECTS = ['Atlas', 'Birch', 'Cedar', 'Delta', 'Ember'];
const schema: CrmSchema = { headerRow: 1, columns: { profileUrl: 'URL', email: 'Email Address', phone: 'Phone' } };
const profile = (i: number) => `https://www.linkedin.com/in/synthetic-${i}`;

/** Contact i matches project p when bit p of i is set, so there are multi-matches and no-matches. */
const matches = (i: number) => PROJECTS.filter((_, p) => (i >> p) & 1);

/** Each tab has its own column order: the header map of one says nothing about another. */
const LAYOUTS = [
  ['Source row', '', '', 'URL', '', '', 'ICP fit', '', '', 'Reviewed'],
  ['', 'Source row', '', '', 'URL', '', '', 'ICP fit', '', '', 'Reviewed'],
  ['URL', 'ICP fit', 'Reviewed', '', '', 'Source row'],
  ['Phone', 'Email Address', 'URL', 'Source row', 'ICP fit', 'Reviewed'],
  ['Notes', 'ICP fit', 'Source row', 'URL', 'Reviewed', 'Email Address', 'Phone'],
];

type Write = { updateCells?: { start: { sheetId: number; rowIndex: number; columnIndex: number }; rows: [{ values: [{ userEnteredValue: { stringValue: string } }] }] }; repeatCell?: { range: { sheetId: number } } };

function world(n: number, destinations: (string | DestinationSpec)[] = PROJECTS) {
  const source = new FakeSheet([['URL', 'Email Address', 'Phone'], ...Array.from({ length: n }, (_, i) => [profile(i), '', ''])], SOURCE);
  const tabs = PROJECTS.map((title, p) => ({ title, sheet: new FakeSheet([LAYOUTS[p]!], 100 + p) }));
  const candidates: Candidate[] = Array.from({ length: n }, (_, i) => ({
    contactId: `li:synthetic-${i}`, source: i + 2, url: profile(i), matches: matches(i),
    evidence: Object.fromEntries(matches(i).map((m) => [m, `role contains "${m}"`])),
    ...(i % 3 && { email: `contact${i}@example.test` }), ...(i % 5 && { phone: `+1 202 555 ${String(1000 + i)}` }),
  }));
  const commits: number[] = [];
  const hooks: { before?: (n: number) => void; after?: (n: number) => void } = {};
  const access: ProjectAccess = {
    list: async () => [{ sheetId: SOURCE, title: 'Source' }, ...tabs.map((t) => ({ sheetId: t.sheet.sheetId, title: t.title }))],
    open: (_title, sheetId) => tabs.find((t) => t.sheet.sheetId === sheetId)!.sheet,
    commit: async (requests) => {
      hooks.before?.(commits.length);
      commits.push(requests.length);
      for (const { updateCells: u, repeatCell: r } of requests as Write[]) {
        const id = u?.start.sheetId ?? r!.range.sheetId;
        const sheet = tabs.find((t) => t.sheet.sheetId === id)!.sheet;
        if (u) sheet.cell(u.start.rowIndex + 1, u.start.columnIndex + 1).value = u.rows[0].values[0].userEnteredValue.stringValue;
        else await sheet.format([{ repeatCell: r }]);
      }
      hooks.after?.(commits.length);
    },
  };
  let id = 0;
  const area = memoryArea();
  const restart = () => new CrmSyncEngine({ projects: access, repo: new CrmStore(area), transport: source, now: () => 1_800_000_000_000, newId: () => `job-${++id}`, batchRows: 100 });
  const engine = restart();
  const preview = async () => {
    const distribution = await planProjects(access, SOURCE, destinations, candidates);
    const proposals = candidates.map((c) => ({ contactId: c.contactId, keys: [c.contactId], values: { ...(c.email && { email: c.email }), ...(c.phone && { phone: c.phone }) } }));
    return engine.preview(schema, proposals, distribution);
  };
  const run = async (job: Awaited<ReturnType<typeof preview>>) => {
    await engine.approve(job.id, job.plans.flatMap((p) => p.changes.map((c) => ({ contactId: p.contactId, key: c.key, approved: true }))), { formatting: true });
    return engine.run(job.id);
  };
  const snapshot = () => structuredClone(tabs.map((t) => t.sheet.cells));
  const urls = (p: number) => tabs[p]!.sheet.cells.flatMap((row) => row.map((c) => c.value)).filter((v) => v.startsWith('https://'));
  return { source, tabs, candidates, access, engine, restart, preview, run, commits, hooks, snapshot, urls };
}

const lost = () => { throw new AgentError('TIMEOUT', 'Google Sheets did not respond in time.', true); };

/** A run with 1000 contacts takes 2.5 to 5.5 s on a busy CI machine; the default limit is 5 s. */
const SCALE_MS = 30_000;

describe('project worksheets (#360)', () => {
  it('does not equate any non-white format with the approved missing-field grey', async () => {
    const w = world(2);
    const contact = w.candidates[1]!;
    delete contact.phone;
    w.hooks.after = () => {
      const header = w.tabs[0]!.sheet.values(1);
      const phone = w.tabs[0]!.sheet.cell(2, header.indexOf('Phone') + 1);
      phone.backgroundStyle = { red: 0.4, green: 0.3, blue: 0.2 };
      throw new AgentError('TIMEOUT', 'Synthetic disconnect after applying values.', true);
    };
    const job = await w.preview();
    expect((await w.run(job)).status).toBe('needs_reconciliation');
    const done = await w.engine.reconcile(job.id);
    expect(done.distribution?.report?.[0]).toMatchObject({ verified: 0, different: 1 });
    expect(w.commits).toHaveLength(1);
  });

  it.each([17, 1000])('routes %i contacts to five projects with their own layouts, and a second run changes nothing', async (n) => {
    const w = world(n);
    const job = await w.preview();
    expect(w.commits).toEqual([]);
    expect(job.distribution!.unassigned!.map((u) => u.source)).toEqual(w.candidates.filter((c) => !c.matches.length).map((c) => c.source));
    const done = await w.run(job);
    expect(done).toMatchObject({ status: 'completed', distribution: { state: 'verified' } });
    if (n === 1000) expect(w.commits.length).toBeGreaterThan(1); // written in bounded batches
    expect(Math.max(...w.commits)).toBeLessThanOrEqual(2_000);

    PROJECTS.forEach((title, p) => {
      const expected = w.candidates.filter((c) => c.matches.includes(title));
      // No contact of another project, and nobody twice.
      expect(w.urls(p)).toEqual(expected.map((c) => c.url));
      const { sheet } = w.tabs[p]!;
      const head = sheet.values(1);
      expected.forEach((c, i) => {
        const at = (name: string) => sheet.cell(i + 2, head.indexOf(name) + 1);
        expect([at('Source row').value, at('ICP fit').value, at('Email Address').value, at('Phone').value]).toEqual([String(c.source), 'Strong candidate', c.email ?? '', c.phone ?? '']);
        expect(!!at('Phone').backgroundStyle).toBe(!c.phone);
      });
      // Nothing outside the five columns.
      const known = new Set(['Source row', 'URL', 'ICP fit', 'Email Address', 'Phone']);
      sheet.cells.slice(1).forEach((row) => row.forEach((c, i) => { if (!known.has(head[i]!)) expect(c).toEqual({ value: '' }); }));
    });
    expect(done.distribution!.report).toEqual(PROJECTS.map((title, p) => {
      const expected = w.urls(p).length;
      return { title, sheetId: 100 + p, expected, verified: expected, notApplied: 0, different: 0 };
    }));

    const before = w.snapshot();
    const writes = w.commits.length;
    expect((await w.run(await w.preview())).distribution!.state).toBe('verified');
    expect(w.commits).toHaveLength(writes);
    expect(w.snapshot()).toEqual(before);
  }, SCALE_MS);

  it.each(['before preview', 'before approval'])('withholds a route when its source classification changes %s', async (when) => {
    const w = world(2, ['Atlas']);
    w.source.cell(1, 4).value = 'Role';
    w.source.cell(3, 4).value = 'Engineer';
    const candidate = w.candidates[1]!;
    candidate.sourceEvidence = { fields: ['role'], hash: rowHash(['Engineer']) };
    const plan = await planProjects(w.access, SOURCE, ['Atlas'], [candidate]);
    if (when === 'before preview') w.source.cell(3, 4).value = 'Accountant';
    const job = await w.engine.preview({ ...schema, columns: { ...schema.columns, role: 'Role' } }, [
      { contactId: candidate.contactId, keys: [candidate.contactId], values: { email: candidate.email, phone: candidate.phone } },
    ], plan);
    if (when === 'before preview') {
      expect(job.distribution?.projects[0]).toMatchObject({ routes: [], withheld: [{ source: 3, kind: 'conflict' }] });
    } else {
      w.source.cell(3, 4).value = 'Accountant';
      const result = await w.run(job);
      expect(result.distribution?.state).not.toBe('verified');
    }
    expect(w.commits).toEqual([]);
  });

  it('requires a new preview when a previously present contact header disappears', async () => {
    const w = world(2, ['Atlas']);
    w.tabs[0]!.sheet.cell(1, 11).value = 'Email Address';
    const job = await w.preview();
    expect(job.distribution?.projects[0]?.headersToAdd).toEqual([{ key: 'phone', column: 12, value: 'Phone' }]);
    w.tabs[0]!.sheet.cell(1, 11).value = '';
    expect((await w.run(job)).status).toBe('blocked');
    expect(w.commits).toEqual([]);
  });

  it('does not refill a destination cell that the owner cleared after preview', async () => {
    const w = world(2, ['Atlas']);
    const sheet = w.tabs[0]!.sheet;
    sheet.cell(1, 11).value = 'Email Address';
    sheet.cell(2, 4).value = profile(1);
    sheet.cell(2, 7).value = 'Strong candidate';
    sheet.cell(2, 11).value = w.candidates[1]!.email!;
    const job = await w.preview();
    expect(job.distribution?.projects[0]?.routes[0]?.fills).not.toContain('email');
    sheet.cell(2, 11).value = '';
    expect((await w.run(job)).status).toBe('blocked');
    expect(sheet.cell(2, 11).value).toBe('');
    expect(w.commits).toEqual([]);
  });

  it.each(['approved edit', 'changed mapping', 'changed evidence'])('revalidates the source independently after its write: %s', async (scenario) => {
    const w = world(2, ['Atlas']);
    w.source.cell(1, 4).value = 'Role';
    w.source.cell(3, 4).value = 'Engineer';
    const candidate = w.candidates[1]!;
    candidate.sourceEvidence = { fields: ['role'], hash: rowHash(['Engineer']) };
    const plan = await planProjects(w.access, SOURCE, ['Atlas'], [candidate]);
    const job = await w.engine.preview({ ...schema, columns: { ...schema.columns, role: 'Role' } }, [
      { contactId: candidate.contactId, keys: [candidate.contactId],
        values: { email: candidate.email, phone: candidate.phone, ...(scenario === 'approved edit' && { role: 'Principal Engineer' }) } },
    ], plan);
    if (scenario === 'changed mapping') {
      const list = w.access.list;
      w.access.list = async () => {
        w.source.cell(1, 4).value = 'Notes';
        return list();
      };
    }
    if (scenario === 'changed evidence') w.source.beforeWrite = () => { w.source.cell(3, 4).value = 'Designer'; };
    await w.engine.approve(job.id, job.plans.flatMap((p) => p.changes.map((c) =>
      ({ contactId: p.contactId, key: c.key, approved: true, ...(c.key === 'role' && { allowOverwrite: true }) }))), { formatting: false });
    const done = await w.engine.run(job.id);
    expect(done.results[0]?.result).toBe('verified');
    if (scenario === 'approved edit') {
      expect(done.status).toBe('completed');
      expect(w.source.cell(3, 4).value).toBe('Principal Engineer');
      expect(w.urls(0)).toEqual([profile(1)]);
    } else {
      expect(done).toMatchObject({ status: 'blocked', blockedReason: expect.stringMatching(/mapping changed|classification evidence/) });
      expect(w.commits).toEqual([]);
    }
  });

  it('does not verify a routed value that only matches after trimming', async () => {
    const w = world(2, ['Atlas']);
    const job = await w.preview();
    w.hooks.after = () => {
      const cell = w.tabs[0]!.sheet.cell(2, 11);
      cell.value = ` ${cell.value}`;
    };
    expect((await w.run(job)).status).toBe('needs_reconciliation');
    const checked = await w.engine.reconcile(job.id);
    expect(checked.distribution?.report?.[0]).toMatchObject({ verified: 0, different: 1 });
    expect(w.commits).toHaveLength(1);
  });

  it('uses the segment given for a worksheet instead of its title', async () => {
    const w = world(4, [{ title: 'Ember', segment: 'Atlas' }]);
    const job = await w.preview();
    expect(job.distribution!.projects[0]!.routes.map((r) => [r.source, r.evidence])).toEqual([[3, 'role contains "Atlas"'], [5, 'role contains "Atlas"']]);
  });

  it('lets a recorded assessment override the derived fit, and shows conflicts without writing them', async () => {
    const w = world(8, ['Atlas']);
    const row = (i: number, fit: string, email = '') => ['', '', '', profile(i), '', '', fit, '', '', '', email];
    w.tabs[0]!.sheet.cells.push(...[row(1, 'Hold'), row(2, 'Strong candidate'), row(7, 'Strong candidate', 'other@example.test')].map((r) => r.map((value): FakeCell => ({ value }))));
    w.tabs[0]!.sheet.cell(1, 11).value = 'Email Address';
    const before = w.snapshot()[0]!.map((r) => r[10]?.value);
    const job = await w.preview();
    const [p] = job.distribution!.projects;
    expect(p!.withheld!.map((x) => [x.source, x.kind])).toEqual([[3, 'held'], [9, 'conflict']]);
    expect(p!.routes.map((r) => [r.source, r.append])).toEqual([[4, false], [5, true], [7, true]]);
    expect(p!.routes[0]!.evidence).toBe('Your recorded assessment: Strong candidate');
    await w.run(job);
    expect(w.tabs[0]!.sheet.cell(2, 11).value).toBe(before[1]);
    expect(w.tabs[0]!.sheet.cell(4, 11).value).toBe('other@example.test');
  });

  it('follows a renamed worksheet by its ID, and refuses a replaced one', async () => {
    const renamed = world(8);
    const job = await renamed.preview();
    renamed.tabs[0]!.title = 'Atlas (2027)';
    expect((await renamed.run(job)).distribution!.report![0]).toMatchObject({ title: 'Atlas (2027)', verified: 4 });

    const replaced = world(8);
    const stale = await replaced.preview();
    replaced.tabs[0] = { title: 'Atlas', sheet: new FakeSheet([LAYOUTS[0]!], 900) };
    expect((await replaced.run(stale)).status).toBe('blocked');
    expect(replaced.commits).toEqual([]);
  });

  it('writes nothing when a destination row or header moved after the preview', async () => {
    for (const change of [
      (s: FakeSheet) => s.cells.splice(1, 0, ['', '', '', profile(99)].map((value) => ({ value }))),
      (s: FakeSheet) => { s.cells[0] = ['Source row', 'URL', 'ICP fit', 'Reviewed'].map((value) => ({ value })); },
    ]) {
      const w = world(8);
      const job = await w.preview();
      change(w.tabs[0]!.sheet);
      expect((await w.run(job)).status).toBe('blocked');
      expect(w.commits).toEqual([]);
    }
  });

  it('refuses a duplicate URL, a missing tab, a name used twice and too many destinations', async () => {
    const w = world(4);
    const s = w.tabs[1]!.sheet;
    s.cell(2, 5).value = profile(1);
    s.cell(3, 5).value = `${profile(1)}/?trk=x`;
    await expect(w.preview()).rejects.toThrow(/duplicate/);
    for (const bad of [['Nowhere'], ['Atlas', 'Atlas'], [], [{ title: ' Atlas' }], Array.from({ length: MAX_DESTINATIONS + 1 }, (_, i) => `T${i}`)]) {
      await expect(planProjects(w.access, SOURCE, bad, w.candidates)).rejects.toThrow(AgentError);
    }
    expect(w.commits).toEqual([]);
  });

  it('confirms a write whose answer came late, even after the owner sorted the rows', async () => {
    const w = world(17);
    w.hooks.after = lost;
    const job = await w.run(await w.preview());
    expect(job.status).toBe('needs_reconciliation');
    const [head, ...rows] = w.tabs[0]!.sheet.cells;
    w.tabs[0]!.sheet.cells = [head!, ...rows.reverse()];
    const done = await w.restart().reconcile(job.id);
    expect(done).toMatchObject({ status: 'completed', distribution: { state: 'verified' } });
    expect(w.commits).toHaveLength(1);
  });

  it('explains a denied project write and checks without resending after restart', async () => {
    const w = world(2, ['Atlas']);
    let attempts = 0;
    w.hooks.before = () => { attempts++; throw FakeSheet.denied(); };
    const job = await w.run(await w.preview());
    expect(job).toMatchObject({ status: 'needs_reconciliation', blockedReason: expect.stringContaining('Google denied access') });
    expect(job.results[0]?.result).toBe('verified');
    const checked = await w.restart().reconcile(job.id);
    expect(checked).toMatchObject({ status: 'blocked', distribution: { report: [{ verified: 0, notApplied: 1 }] } });
    expect(attempts).toBe(1);
    expect(w.commits).toEqual([]);
    expect(w.urls(0)).toEqual([]);
  });

  it('reports a partly applied write per destination and completes it without adding anyone twice', async () => {
    const w = world(1000);
    w.hooks.before = (n) => { if (n === 1) lost(); };
    const job = await w.run(await w.preview());
    expect(job.status).toBe('needs_reconciliation');
    await expect(w.engine.resume(job.id)).rejects.toThrow();
    const checked = await w.engine.reconcile(job.id);
    expect(checked).toMatchObject({ status: 'blocked', distribution: { state: 'conflict' } });
    const report = checked.distribution!.report!;
    expect(report.reduce((s, r) => s + r.verified, 0)).toBeGreaterThan(0);
    expect(report.reduce((s, r) => s + r.notApplied, 0)).toBeGreaterThan(0);
    expect(w.commits).toHaveLength(1); // checking never writes

    w.hooks.before = undefined;
    expect((await w.run(await w.preview())).distribution!.state).toBe('verified');
    PROJECTS.forEach((title, p) => expect([...w.urls(p)].sort()).toEqual(w.candidates.filter((c) => c.matches.includes(title)).map((c) => c.url).sort()));
  }, SCALE_MS);

  it('stops between batches when a worksheet changed, and never sends a change twice', async () => {
    const w = world(1000);
    w.hooks.after = (n) => { if (n === 1) w.tabs[4]!.sheet.cell(1, 4).value = 'Link'; };
    const job = await w.run(await w.preview());
    expect(job.status).toBe('needs_reconciliation');
    expect(w.commits).toHaveLength(1);

    const deaf = world(4);
    deaf.access.commit = async (requests) => { deaf.commits.push(requests.length); };
    expect((await deaf.run(await deaf.preview())).status).toBe('needs_reconciliation');
    expect(deaf.commits).toHaveLength(1);
  }, SCALE_MS);
});
