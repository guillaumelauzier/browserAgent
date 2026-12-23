/**
 * Calibration of the content rules (#353) against judgements written by an
 * engineering agent, not by human reviewers. The numbers are what the rules
 * scored, misses included; they are pinned so a change to a rule shows here
 * and in docs/QA-CONTENT-REVIEW.md, not because they are good.
 */
import { describe, expect, it } from 'vitest';
import { calibrate, SETS } from '../fixtures/qa/content/calibrate';

describe('agreement with the synthetic judgements', () => {
  it('first set: the rules were written with these pages in view', async () => {
    const r = await calibrate(SETS.first);
    expect(r.rates).toEqual({
      page: { found: 25, missed: 0, extra: 0, precision: 1, recall: 1 },
      audience: { found: 50, missed: 1, extra: 0, precision: 1, recall: 0.98 },
      agreement: 0.93,
    });
    // "Invoice" is on the page, but for approving other people's.
    expect(r.audience.missed).toEqual(['cleanpath, freelancer: topic-missing / capability']);
  });

  it('second set: the rules were widened after it', async () => {
    expect((await calibrate(SETS.second)).rates).toEqual({
      page: { found: 12, missed: 0, extra: 0, precision: 1, recall: 1 },
      audience: { found: 24, missed: 0, extra: 0, precision: 1, recall: 1 },
      agreement: 1,
    });
  });

  it('third set: unseen wording, where most planted copy problems are missed', async () => {
    const r = await calibrate(SETS.third);
    expect(r.rates).toEqual({
      page: { found: 1, missed: 6, extra: 0, precision: 1, recall: 0.14 },
      audience: { found: 12, missed: 5, extra: 9, precision: 0.57, recall: 0.71 },
      agreement: 0.94,
    });
    expect(r.answers.disagreements).toEqual(['backup, security: relevance is insufficient-evidence, expected partly', 'forms, security: relevance is insufficient-evidence, expected partly']);
  });
});
