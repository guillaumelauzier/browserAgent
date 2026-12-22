/** Exact wave card (#37): a verified document that no longer passes shows its reason and the owner's choices. Synthetic only. */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { LoopProjectView } from '../../src/research/loop/types';
import { ExactWaveCard } from '../../src/ui/components/loop/ExactWaveCard';

const act = async () => undefined;
const assignment = (roundId: string, index: number, documentProblem?: object) => ({
  id: `${roundId}-a${index}`, roundId, order: index, agent: 'perplexity', prompt: `Synthetic prompt ${index}`, status: 'completed', researchDoneAt: 1,
  artifact: { fileId: 'fixtureDoc000001', name: 'Synthetic report' },
  exact: { index, source: 'label', researcherLabel: `Perplexity 0${index + 1}`, ...(documentProblem && { documentProblem }) },
});
const html = (current: string, assignments: object[], recordedAt?: number) =>
  renderToStaticMarkup(
    <ExactWaveCard
      view={{ project: { id: 'prj-ui', currentRoundId: current, config: { protocol: 'exact' } }, rounds: [{ id: 'r1', seq: 1, exact: { source: 'latest', recordedAt: 1 } }, { id: 'r2', seq: 2, exact: { source: 'next', ...(recordedAt && { recordedAt }) } }], assignments, turns: [], events: [] } as unknown as LoopProjectView}
      busy={false}
      act={act}
    />,
  );
const changed = { fileId: 'fixtureDoc000001', reason: '"Synthetic report" changed after verification.', at: 1, changed: true };
const trashed = { fileId: 'fixtureDoc000001', reason: '"Synthetic report": not a current document.', at: 1 };

describe('ExactWaveCard document problems', () => {
  it('offers the current version of an edited document, and only a replacement for one that is gone', () => {
    const edited = html('r1', [assignment('r1', 0, changed)]);
    expect(edited).toMatch(/changed after verification/);
    expect(edited).toMatch(/Needs you/);
    expect(edited).toMatch(/Accept the current version/);
    const gone = html('r1', [assignment('r1', 0, trashed)]);
    expect(gone).not.toMatch(/Accept the current version/);
    expect(gone).toMatch(/Use this document \(checked in Drive\)/);
    expect(html('r1', [assignment('r1', 0)])).not.toMatch(/Needs you|Use this document/);
  });

  it('shows the finished wave\'s problem while "Next" waits, not after the next wave was read', () => {
    const list = [assignment('r1', 0, changed), assignment('r1', 1)];
    expect(html('r2', list)).toMatch(/data-testid="loop-exact-earlier"/);
    expect(html('r2', list)).not.toMatch(/Perplexity 02/);
    expect(html('r2', list, 5)).not.toMatch(/loop-exact-earlier/);
    expect(html('r2', [assignment('r1', 0)])).not.toMatch(/loop-exact-earlier/);
  });
});
