/** Perplexity mode/model labels are evidence only; drift warns and never stops (#33). Synthetic labels. */
import { describe, expect, it } from 'vitest';
import { perplexityLabels } from '../../src/research/orchestration/adapters/perplexity';

describe('perplexityLabels', () => {
  it('records the shown mode and model as evidence', () => {
    expect(perplexityLabels({ modeLabel: 'Research', modelLabel: 'Synthetic Model' })).toEqual({ evidence: 'Shown: mode "Research", model "Synthetic Model" (evidence only).', warnings: [] });
  });
  it('warns on drift from the expected values (case and spacing aside), never more', () => {
    const r = perplexityLabels({ modeLabel: 'Search', modelLabel: 'synthetic  model' }, { mode: 'Research', model: 'Synthetic Model' });
    expect(r.warnings).toEqual(['Perplexity shows mode "Search", not the expected "Research". Kept going; the mode was not changed.']);
  });
  it('says nothing when the page shows no labels', () => {
    expect(perplexityLabels({}, { mode: 'Research' })).toEqual({ warnings: [] });
  });
});
