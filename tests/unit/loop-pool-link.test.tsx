import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildConfig } from '../../src/research/loop/ResearchLoopEngine';
import type { LoopAssignment, LoopProject, LoopRound } from '../../src/research/loop/types';
import { checkSummary, driveCheckSummary, failedChecks, linkLocked, poolChoices, PoolLinkView, type PoolLinkViewProps } from '../../src/ui/components/loop/PoolLinkCard';
import { T0, chatgptUrl, fixtureProject } from '../orchestrationFixtures';

const pool = fixtureProject({ id: 'prj-ui', tag: 'ui', perplexity: 2, gemini: 1 });

function loop(over: Partial<LoopProject> = {}): LoopProject {
  return {
    id: 'loop-ui',
    config: buildConfig(undefined, { projectName: 'UI loop', coordinatorUrl: pool.coordinator.active.conversationUrl }),
    status: 'awaiting_user',
    phase: 'ready',
    initializedAt: T0,
    sessionChecks: {},
    tabs: {},
    corrections: 0,
    autoContinue: false,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

const view = (props: Partial<PoolLinkViewProps>) =>
  renderToStaticMarkup(<PoolLinkView project={loop()} choices={poolChoices([pool], loop())} current={[]} selected="" busy={false} onSelect={() => undefined} onLink={() => undefined} onUnlink={() => undefined} {...props} />);

describe('researcher pool link control', () => {
  it('offers pools with the reasons the engine would refuse them', () => {
    const other = fixtureProject({ id: 'prj-other', tag: 'other' });
    const noRegister = { ...pool, id: 'prj-noreg', drive: { folderId: 'fixtureFolder0001', libraryFolderIds: [] } };
    const taken = { ...pool, id: 'prj-taken' };
    const archived = { ...pool, id: 'prj-arch', archived: true };
    const choices = poolChoices([pool, other, noRegister, taken, archived], loop(), [{ id: 'loop-2', orchestration: { registryProjectId: 'prj-taken', linkedAt: T0 } }]);
    expect(choices.map((c) => [c.pool.id, c.problem ?? 'ok'])).toEqual([
      ['prj-ui', 'ok'],
      ['prj-other', expect.stringMatching(/not this loop's coordinator/)],
      ['prj-noreg', expect.stringMatching(/no master register/)],
      ['prj-taken', expect.stringMatching(/another research loop/)],
    ]);
  });

  it('locks the link while running or mid-wave, like the engine', () => {
    expect(linkLocked(loop({ status: 'running' }), undefined, [])).toMatch(/Pause/);
    const open = { state: 'dispatching' } as LoopRound;
    expect(linkLocked(loop({ status: 'paused' }), open, [])).toMatch(/between waves/);
    expect(linkLocked(loop(), undefined, [{ status: 'failed' } as LoopAssignment])).toMatch(/between waves/);
    expect(linkLocked(loop(), { state: 'completed' } as LoopRound, [])).toBeUndefined();
  });

  it('renders the choice when unlinked, and the pool, wave and gate when linked, without conversation URLs', () => {
    const unlinked = view({ selected: pool.id });
    expect(unlinked).toContain('Link to researcher pool');
    expect(unlinked).toContain(pool.name);

    const p = loop({ orchestration: { registryProjectId: pool.id, linkedAt: T0, briefedGeneration: 1 } });
    const round = { id: 'r1', state: 'reconciling', wave: { nonce: 'n-x', roster: {} as never, waveId: 'W-001', gate: { open: false, at: T0, problems: ['Evidence ID EV-1 (W-001-A1) is not in the register.'] } } } as unknown as LoopRound;
    const a = { id: 'a1', status: 'completed', v2: { assignmentId: 'W-001-A1', agentId: pool.researchers[0]!.id, waveId: 'W-001', required: true, evidenceIds: ['EV-1'], conversationKey: 'k', workItemId: 'w' } } as unknown as LoopAssignment;
    const linked = view({ project: p, choices: poolChoices([pool], p), round, current: [a], locked: 'Available between waves: finish or stop the open round first.' });
    expect(linked).toContain('Unlink pool');
    expect(linked).toContain('W-001');
    expect(linked).toContain('closed');
    expect(linked).toContain('is not in the register');
    expect(linked).toContain(pool.researchers[0]!.id);
    for (const r of pool.researchers) expect(linked).not.toContain(r.conversationUrl!);
    expect(linked).not.toContain(chatgptUrl('ui-coord-1'));
  });

  it('#244: shows how the last Drive check chose what to read (counts only; the feed is a hint)', () => {
    const hint = { at: T0, mode: 'hint' as const, checked: 1, skipped: 3, changesRead: 12, changesMatched: 1, folderReads: { hits: 4, misses: 1 } };
    expect(driveCheckSummary(hint)).toBe('hint from Drive changes · 1 checked, 3 not changed (checked later) · 1 of 12 changes in this project · folder reads 1 (4 reused)');
    expect(driveCheckSummary({ at: T0, mode: 'full', reason: 'every_nth', checked: 4, skipped: 0, changesRead: 0, changesMatched: 0 })).toBe('full · 4 checked (every 5th check)');
    expect(driveCheckSummary({ at: T0, mode: 'full', reason: 'forced', checked: 2, skipped: 0, changesRead: 0, changesMatched: 0 })).toBe('full · 2 checked (you pressed Verify Drive)');
    const p = loop({ orchestration: { registryProjectId: pool.id, linkedAt: T0, briefedGeneration: 1, driveCheck: hint } });
    expect(view({ project: p, choices: poolChoices([pool], p) })).toContain('Drive check');
  });

  it('shows the pool session check per researcher, ignoring checks of an older conversation, without URLs', () => {
    const [px0, px1, gm0] = pool.researchers;
    expect(checkSummary(pool.researchers, undefined)).toMatch(/Not checked yet/);
    const checks = {
      [px0!.id]: { ok: true, at: T0, message: 'Connected.', url: px0!.conversationUrl! },
      [px1!.id]: { ok: false, at: T0, message: 'Sign in to continue.', url: px1!.conversationUrl! },
      // Checked before its conversation changed: does not count.
      [gm0!.id]: { ok: false, at: T0, message: 'Old failure.', url: chatgptUrl('ui-old-1') },
    };
    expect(checkSummary(pool.researchers, checks)).toBe('1 of 3 usable · 1 not checked yet');
    expect(failedChecks(pool.researchers, checks).map((f) => f.id)).toEqual([px1!.id]);
    const p = loop({ orchestration: { registryProjectId: pool.id, linkedAt: T0, researcherChecks: checks } });
    const html = view({ project: p, choices: poolChoices([pool], p) });
    expect(html).toContain('1 of 3 usable');
    expect(html).toContain('Sign in to continue.');
    expect(html).not.toContain('Old failure.');
    for (const r of pool.researchers) expect(html).not.toContain(r.conversationUrl!);
  });

  it('M03: shows a delivery hold with exact owner instructions and a Recheck button, names only', () => {
    const p = loop({ orchestration: { registryProjectId: pool.id, linkedAt: T0 } });
    const hold = {
      kind: 'misplaced',
      message: "rs-1 (W-001-A1): the main document 'W-001-A1-Report' exists but is in folder 'Scratch', not in the authorized folder 'Research'. It is not accepted where it is.",
      instructions: "Move file 'W-001-A1-Report' into folder 'Research' in Google Drive, then click \"Recheck Drive\" (Verify Drive).",
      at: T0,
      misplaced: { fileId: 'fixtureDocHidden0001', fileName: 'W-001-A1-Report', currentParentId: 'fixtureScratch000001', currentParentName: 'Scratch', expectedFolderId: 'fixtureFolder0001', expectedFolderName: 'Research', part: 'main document', foundAt: T0 },
    };
    const a = { id: 'a1', status: 'manual_intervention', deliveryHold: hold, v2: { assignmentId: 'W-001-A1', agentId: pool.researchers[0]!.id, waveId: 'W-001', required: true, evidenceIds: [], conversationKey: 'k', workItemId: 'w' } } as unknown as LoopAssignment;
    const html = view({ project: p, choices: poolChoices([pool], p), current: [a], onRecheck: () => undefined });
    expect(html).toContain('File outside the authorized folder');
    expect(html).toContain('Move file &#x27;W-001-A1-Report&#x27; into folder &#x27;Research&#x27;');
    expect(html).toContain('Recheck Drive');
    expect(html).not.toContain('fixtureDocHidden0001');
    expect(html).not.toContain('fixtureScratch000001');
    const done = { ...a, status: 'completed', reconciled: { at: T0, by: 'owner', fileName: 'W-001-A1-Report', expectedFolderName: 'Research' } } as unknown as LoopAssignment;
    delete (done as { deliveryHold?: unknown }).deliveryHold;
    expect(view({ project: p, choices: poolChoices([pool], p), current: [done] })).toContain('Reconciled: you moved');
  });
});
