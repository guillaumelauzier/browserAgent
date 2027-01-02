import { describe, expect, it, vi } from 'vitest';
import { COLORS } from '../../src/crm/formatting';
import { suggestMapping } from '../../src/crm/schema';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import { collectSelected, ReadProgress, type ProfileRead, type Selection } from '../../src/crm/selectedReview';
import { FakeSheet, profileCard } from './crmFakes';

async function setup(n = 1) {
  const headers = ['First Name','Last Name','URL','Email Address','Phone','Website'];
  const urls = Array.from({ length: n }, (_, i) => 'https://www.linkedin.com/in/synthetic-' + i);
  const sheet = new FakeSheet([headers, ...urls.map(url => ['Test','Example',url,'','',''])]);
  const store = new CrmStore(memoryArea());
  let serial = 0;
  const service = new CrmService({ store, transport: () => sheet, newId: () => 'job-' + ++serial });
  await service.configure({
    sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' },
    schema: { headerRow: 1, columns: suggestMapping({}, headers) },
    taxonomy: { segments: ['designer','engineer'].map(label => ({ id: label, label,
      criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: [label] } }] })) },
  });
  const { view } = await service.importQueue();
  const input: Selection = { sheetKey: view.selectionKey!, confirmed: true, basis: 'consent', rows: view.queue.map(q => ({ id: q.id, url: q.profileUrl!, row: q.rowHint })) };
  const cards = urls.map((url, i) => ({
    url, professional: 'Designer synthetic private paragraph',
    email: i < 14 ? 'test' + i + '@example.test' : undefined, phone: [0, 2, 14].includes(i) ? '+1 202 555 0100' : undefined,
  }));
  return { service, store, sheet, input, cards };
}

describe('Selected-row CRM review', () => {
  it('checks all 34 cells, including independent grey fills, project rules and a write-free repeat', async () => {
    const { service, sheet, input, cards } = await setup(17);
    const reader = vi.fn(async (url: string) => profileCard(url, cards.find(c => c.url === url)));
    const { job, reports } = await service.previewSelected(input, reader);
    expect(reader).toHaveBeenCalledTimes(17);
    expect(reports[0]?.projects).toEqual(['designer — match (contains "designer")', 'engineer — no match']);
    expect(JSON.stringify(job)).not.toContain('private paragraph');
    expect(sheet.log.filter(s => /write|format/.test(s))).toEqual([]);
    const approvals = job.plans.flatMap(p => p.changes.map(c => ({ contactId: p.contactId, key: c.key, approved: true })));
    await service.approve(job.id, approvals, true);
    const done = await service.run(job.id);
    expect(done.results.filter(r => r.result === 'verified')).toHaveLength(17);
    cards.forEach((card, i) => {
      for (const [column, value] of [[4, card.email], [5, card.phone]] as const) {
        const cell = sheet.cell(i + 2, column);
        expect(cell.value).toBe(value ?? '');
        expect(cell.backgroundStyle).toEqual(value ? undefined : COLORS.grey);
        expect(cell.background).toEqual(value ? undefined : COLORS.grey);
      }
      expect(sheet.cell(i + 2, 6)).toEqual({ value: '' });
    });
    expect((await service.previewSelected(input, reader)).job.plans).toEqual([]);
    expect(sheet.log.filter(s => /write|format/.test(s))).toEqual(['write 17', 'format 17']);
  });

  it('gives project worksheets the matched rule, or the owner’s decision, as evidence (#339, #360)', async () => {
    const { service, store, sheet, input, cards } = await setup();
    const segments = (await service.view()).config.taxonomy.segments;
    await service.configure({ taxonomy: { version: 2, segments, projects: [
      { id: 'studio', label: 'Studio', include: [{ attribute: 'role', match: { anyOf: ['designer'] } }] },
      { id: 'stage', label: 'Stage', include: [{ attribute: 'role', match: { anyOf: ['pilot'] } }] },
    ] } });
    await service.reviewFit(input.rows[0]!.id, 'stage', 'match');
    const { candidates } = await collectSelected(await store.load(), sheet, input, async () => profileCard(cards[0]!.url, cards[0]), Date.now(), new ReadProgress());
    expect(candidates[0]).toMatchObject({ matches: ['designer', 'Studio', 'Stage'],
      evidence: { designer: 'role contains "designer"', Studio: 'role contains "designer"', Stage: 'Your recorded assessment: match' } });
  });

  it('reports per-project ICPs next to the segments, and an owner-reviewed fit wins (#339)', async () => {
    const { service, input, cards } = await setup();
    const segments = (await service.view()).config.taxonomy.segments;
    await service.configure({ taxonomy: { version: 2, segments, projects: [
      { id: 'studio', label: 'Studio', include: [{ attribute: 'role', match: { anyOf: ['designer'] } }] },
      { id: 'stage', label: 'Stage', include: [{ attribute: 'role', match: { anyOf: ['designer'] } }, { attribute: 'needs', match: { anyOf: ['lighting'] } }] },
    ] } });
    const read = async () => profileCard(cards[0]!.url, { ...cards[0]!, professional: 'Designer synthetic private paragraph\nExample University, 1994 - 1998' });
    const first = await service.previewSelected(input, read);
    expect(first.reports[0]?.projects).toEqual(['designer — match (contains "designer")', 'engineer — no match', 'Studio: match (100%) — matched role contains "designer"', 'Stage: unknown (50%) — matched role contains "designer" — missing needs']);
    expect(JSON.stringify(first)).not.toMatch(/private paragraph|University|1994/);
    await service.reviewFit(input.rows[0]!.id, 'studio', 'conflict');
    expect((await service.previewSelected(input, read)).reports[0]?.projects[2]).toBe('Studio: conflict — reviewed by owner, rules say match');
  });

  it('refuses unconfirmed, stale, duplicate and substituted identities before opening anything', async () => {
    const { service, sheet, input } = await setup();
    const reader = vi.fn(async (): Promise<ProfileRead> => ({ status: 'inconclusive', reason: 'timeout' }));
    await expect(service.previewSelected({ ...input, sheetKey: 'other' }, reader)).rejects.toThrow();
    await expect(service.previewSelected({ ...input, confirmed: false }, reader)).rejects.toThrow();
    await expect(service.previewSelected({ ...input, rows: [] }, reader)).rejects.toThrow();
    await expect(service.previewSelected({ ...input, rows: [...input.rows, ...input.rows] }, reader)).rejects.toThrow();
    sheet.cell(2, 3).value += '-other';
    await expect(service.previewSelected(input, reader)).rejects.toThrow();
    expect(reader).not.toHaveBeenCalled();
  });

  it('never interprets an unreadable page, invalid field or identity mismatch as absence', async () => {
    const { service, input, cards, sheet } = await setup();
    const good = profileCard(cards[0]!.url, cards[0]);
    for (const card of [null, { status: 'inconclusive', reason: 'timeout' }, { ...good, email: { outcome: 'present', value: '' } }, { ...good, phone: { outcome: 'present', value: 'unknown' } },
      { ...good, email: { outcome: 'incomplete' } }, { ...good, email: undefined }, { ...good, url: good.url + 'other' }, { status: 'not_found', url: good.url + 'other' }]) {
      await expect(service.previewSelected(input, async () => card as ProfileRead)).rejects.toThrow();
    }
    expect(sheet.log.every(s => s.startsWith('read'))).toBe(true);
  });

  it('protects formulas, links and owner backgrounds, and refuses a mid-read edit', async () => {
    const { service, input, sheet } = await setup(3);
    sheet.cell(2, 4).formula = true;
    sheet.cell(3, 4).link = 'https://example.test';
    sheet.cell(4, 4).background = COLORS.red;
    const reader = async (url: string) => profileCard(url);
    const { job } = await service.previewSelected(input, reader);
    expect(job.plans.flatMap(p => p.formatPreview.map(f => f.key))).toEqual(['phone', 'phone', 'phone']);
    await expect(service.previewSelected(input, async url => {
      sheet.cell(2, 3).value = 'https://www.linkedin.com/in/different-example';
      return reader(url);
    })).rejects.toThrow();
  });
});

async function projects() {
  const headers = ['URL', 'Email Address', 'Phone'];
  const urls = Array.from({ length: 17 }, (_, i) => 'https://www.linkedin.com/in/example-' + i);
  const source = new FakeSheet([headers, ...urls.map(u => [u, '', ''])]);
  const titles = ['Studio', 'Gallery'];
  const tabs = titles.map((_, offset) => {
    const pad = offset ? [''] : [];
    return new FakeSheet([
      [...pad, 'Source row', '', '', 'URL', '', '', 'ICP fit', '', '', 'Reviewed'],
      ...urls.map((u, i) => [...pad, String(i + 2), '', '', u + '/', '', '', [6, 12].includes(i) ? 'Strong candidate' : 'Review']).reverse(),
    ], 8 + offset);
  });
  const sheets = [source, ...tabs];
  const store = new CrmStore(memoryArea());
  let n = 0;
  let timeout = false;
  const commitProjects = vi.fn(async (requests: object[]) => {
    for (const req of requests) {
      const { updateCells: u, repeatCell: rc } = req as {
        updateCells?: { start: { sheetId: number; rowIndex: number; columnIndex: number }; rows: [{ values: [{ userEnteredValue: { stringValue: string } }] }] };
        repeatCell?: { range: { sheetId: number } };
      };
      if (u) sheets[u.start.sheetId - 7]!.cell(u.start.rowIndex + 1, u.start.columnIndex + 1).value = u.rows[0].values[0].userEnteredValue.stringValue;
      else await sheets[rc!.range.sheetId - 7]!.format([req]);
    }
    if (timeout) throw new Error('lost response');
  });
  const google = { account: 'account-a' };
  const service = new CrmService({
    store, transport: ref => sheets[ref.sheetId - 7]!, newId: () => 'j' + ++n, account: async () => google.account,
    workbook: () => ({
      listSheets: async () => sheets.map((s, i) => ({ sheetId: s.sheetId, title: i ? titles[i - 1]! : 'Source' })),
      commitProjects, addSheet: async () => { throw new Error('unexpected'); },
    }),
  });
  await service.configure({
    sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Source' },
    schema: { headerRow: 1, columns: { profileUrl: 'URL', email: 'Email Address', phone: 'Phone' } },
    taxonomy: { segments: [{ id: 'studio', label: 'Studio', criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: ['designer'] } }] }] },
  });
  const { view } = await service.importQueue();
  const input: Selection = { sheetKey: view.selectionKey!, confirmed: true, basis: 'consent', projectTitles: [...titles],
    rows: view.queue.map(q => ({ id: q.id, url: q.profileUrl!, row: q.rowHint })) };
  const preview = async () => (await service.previewSelected(input, async url => {
    const i = urls.indexOf(url);
    return profileCard(url, { professional: 'Designer', email: [4, 7, 12].includes(i) ? undefined : 'example' + i + '@example.test',
      phone: [3, 7, 15].includes(i) ? '+1 202 555 0100' : undefined });
  })).job;
  const approve = async (job: Awaited<ReturnType<typeof preview>>) => {
    await service.approve(job.id, job.plans.flatMap(p => p.changes.map(c => ({ contactId: p.contactId, key: c.key, approved: true }))), true);
    return service.run(job.id);
  };
  return { preview, approve, tabs, service, commitProjects, input, titles, store, google, loseReply: () => { timeout = true; } };
}

describe('Selected project distribution', () => {
  it('joins by URL across shifted, reversed assessments and reruns without a second write', async () => {
    const { preview, approve, tabs, commitProjects } = await projects();
    const job = await preview();
    expect(job.distribution?.projects.map(p => p.routes.map(r => r.source))).toEqual([[8, 14], [8, 14]]);
    expect(commitProjects).not.toHaveBeenCalled();
    expect((await approve(job)).distribution?.state).toBe('verified');
    for (const [offset, sheet] of tabs.entries()) {
      expect(sheet.cell(1, 11 + offset).value).toBe('Email Address');
      expect(sheet.cell(12, 11 + offset).value).toBe('example6@example.test');
      expect(sheet.cell(12, 12 + offset).backgroundStyle).toEqual(COLORS.grey);
      expect(sheet.cell(6, 11 + offset).backgroundStyle).toEqual(COLORS.grey);
      expect(sheet.cell(6, 12 + offset).backgroundStyle).toEqual(COLORS.grey);
      expect(sheet.cell(18, 11 + offset)).toEqual({ value: '' });
    }
    expect((await approve(await preview())).status).toBe('completed');
    expect(commitProjects).toHaveBeenCalledTimes(1);
  });
  it('uses matching segment labels for new contacts and respects recorded holds', async () => {
    const { tabs, preview, approve } = await projects();
    tabs[0]!.cells.pop();
    const job = await preview();
    expect(job.distribution?.projects[0]?.routes.filter(r => r.append).map(r => r.source)).toEqual([2]);
    expect((await approve(job)).status).toBe('completed');
    expect(tabs[0]!.cell(18, 4).value).toBe('https://www.linkedin.com/in/example-0');
    expect((await preview()).distribution?.projects[0]?.routes.some(r => r.append)).toBe(false);
  });
  it('reconciles an applied project write by reading only', async () => {
    const { preview, approve, service, commitProjects, loseReply } = await projects();
    loseReply();
    const job = await approve(await preview());
    expect(job.status).toBe('needs_reconciliation');
    await expect(service.resume(job.id)).rejects.toThrow();
    expect((await service.reconcile(job.id)).distribution?.state).toBe('verified');
    expect(commitProjects).toHaveBeenCalledTimes(1);
  });
  it('blocks project writes after drift, declines unapproved fills and rejects duplicate URLs', async () => {
    const { preview, approve, service, tabs, commitProjects } = await projects();
    const job = await preview();
    await expect(service.approve(job.id, [], true)).rejects.toThrow();
    tabs[1]!.cell(12, 8).value = 'Review';
    expect((await approve(job)).status).toBe('blocked');
    expect(commitProjects).not.toHaveBeenCalled();
    tabs[0]!.cell(3, 4).value = tabs[0]!.cell(2, 4).value;
    await expect(preview()).rejects.toThrow();
  });
  it('rejects other targets, formula cells and ambiguous names', async () => {
    const { preview, input, tabs } = await projects();
    for (const projectTitles of [['Source'], ['Other'], ['Gallery', 'Gallery']]) {
      input.projectTitles = projectTitles;
      await expect(preview()).rejects.toThrow();
    }
    input.projectTitles = ['Studio'];
    tabs[0]!.cell(12, 11).formula = true;
    await expect(preview()).rejects.toThrow();
  });
  it('stops before the project write when another Google account is connected', async () => {
    const { preview, approve, commitProjects, google, tabs } = await projects();
    const job = await preview();
    const read = tabs[0]!.readRows.bind(tabs[0]!);
    tabs[0]!.readRows = async (...args) => { google.account = 'account-b'; return read(...args); };
    const done = await approve(job).catch((e: unknown) => e);
    expect(String((done as { message?: string }).message ?? (done as { status: string }).status)).toMatch(/account|reconcil/);
    expect(commitProjects).not.toHaveBeenCalled();
  });
  it('remembers project worksheets, refuses malformed ones and reads a job stored before #360', async () => {
    const { preview, input, service, store, commitProjects, loseReply, approve } = await projects();
    const destinations = [{ title: 'Studio' }, { title: 'Gallery', segment: 'Studio' }];
    expect((await service.configure({ destinations })).config.destinations).toEqual(destinations);
    await expect(service.configure({ destinations: [{ title: 'Studio' }, { title: 'Studio' }] })).rejects.toThrow();
    expect((await service.configure({ destinations: [] })).config.destinations).toBeUndefined();

    delete input.projectTitles;
    input.destinations = destinations;
    loseReply();
    const job = await approve(await preview());
    expect(job.status).toBe('needs_reconciliation');
    // The older shape: a table offset, no columns, evidence or withheld contacts.
    await store.update(s => {
      const d = s.jobs.find(j => j.id === job.id)!.distribution!;
      delete d.unassigned;
      d.projects.forEach((p, offset) => { delete p.columns; delete p.withheld; p.offset = offset; });
    });
    expect((await service.reconcile(job.id)).distribution?.state).toBe('verified');
    expect(commitProjects).toHaveBeenCalledTimes(1);
  });
});

describe('a second manual export after the CRM wrote professional details (#76, #360)', () => {
  const url = 'https://www.linkedin.com/in/synthetic-1';
  async function world() {
    const source = new FakeSheet([['URL', 'Role', 'Email Address', 'Phone'], [url, '', '', '']]);
    const tabs = ['Studio', 'Gallery'].map((_, i) => new FakeSheet([['Source row', '', '', 'URL', '', '', 'ICP fit', '', '', 'Reviewed']], 8 + i));
    const sheets = [source, ...tabs];
    let n = 0;
    const service = new CrmService({
      store: new CrmStore(memoryArea()), transport: (ref) => sheets[ref.sheetId - 7]!, newId: () => 'j' + ++n,
      workbook: () => ({
        listSheets: async () => ['Source', 'Studio', 'Gallery'].map((title, i) => ({ sheetId: 7 + i, title })),
        addSheet: async () => { throw new Error('unexpected'); },
        commitProjects: async (requests) => {
          for (const { updateCells: u } of requests as { updateCells: { start: { sheetId: number; rowIndex: number; columnIndex: number }; rows: [{ values: [{ userEnteredValue: { stringValue: string } }] }] } }[]) {
            sheets[u.start.sheetId - 7]!.cell(u.start.rowIndex + 1, u.start.columnIndex + 1).value = u.rows[0].values[0].userEnteredValue.stringValue;
          }
        },
      }),
    });
    await service.configure({
      sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Source' },
      schema: { headerRow: 1, columns: { profileUrl: 'URL', role: 'Role', email: 'Email Address', phone: 'Phone' } },
      taxonomy: { segments: ['Studio', 'Gallery'].map((label) => ({ id: label, label, criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: ['designer'] } }] })) },
      destinations: [{ title: 'Studio' }],
    });
    const contactId = (await service.importQueue()).view.queue[0]!.id;
    const capture = (fields: Record<string, string>) => service.capture({ contactId, source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields });
    const sync = async () => {
      const job = await service.preview();
      await service.approve(job.id, job.plans.flatMap((p) => p.changes.map((c) => ({ contactId: p.contactId, key: c.key, approved: true }))), false);
      return service.run(job.id);
    };
    const again = async () => {
      await capture({ phone: '+1 202 555 0100' });
      await service.configure({ destinations: [{ title: 'Studio' }, { title: 'Gallery' }] });
      return service.preview();
    };
    await capture({ role: 'Designer', email: 'sam@example.test' });
    return { service, source, tabs, sync, again };
  }
  const routed = (job: Awaited<ReturnType<CrmService['preview']>>) => job.distribution!.projects.map((p) => p.routes.length);

  it('does not take its own write for a changed worksheet', async () => {
    const w = await world();
    expect((await w.sync()).status).toBe('completed');
    expect(w.source.cell(2, 2).value).toBe('Designer');
    expect(routed(await w.again())).toEqual([1, 1]);
    expect((await w.sync()).status).toBe('completed');
    expect(w.source.cell(2, 4).value).toBe('+1 202 555 0100');
    expect(w.tabs[1]!.values(2)[3]).toBe(url);
  });
  it('also after a write that only a later check could confirm', async () => {
    const w = await world();
    w.source.nextWriteFault = 'timeout_applied';
    const first = await w.sync();
    if (first.status !== 'completed') await w.service.reconcile(first.id);
    expect(w.source.cell(2, 2).value).toBe('Designer');
    expect(routed(await w.again())).toEqual([1, 1]);
  });
  it('still holds the contact when somebody else changed the worksheet', async () => {
    const w = await world();
    await w.sync();
    w.source.cell(2, 2).value = 'Accountant';
    expect(routed(await w.again())).toEqual([0, 0]);
  });
});
