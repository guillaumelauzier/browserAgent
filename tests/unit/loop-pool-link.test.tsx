import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildConfig } from '../../src/research/loop/ResearchLoopEngine';
import type { LoopAssignment, LoopProject, LoopRound } from '../../src/research/loop/types';
import { linkLocked, poolChoices, PoolLinkView, type PoolLinkViewProps } from '../../src/ui/components/loop/PoolLinkCard';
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
});
