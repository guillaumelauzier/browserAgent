import { describe, expect, it, vi } from 'vitest';
import { audienceFromIcp } from '../../src/qa/content/audience';
import type { AudienceProfile } from '../../src/qa/content/contract';
import type { RawPage } from '../../src/qa/content/pageReader';
import { over, world } from '../capabilityFixtures';

const profile: AudienceProfile = {
  id: 'ops', label: 'Operations teams', locale: 'en-GB', stage: 'exploring',
  goals: [{ id: 'access', text: 'Understand how single sign-on works.', topic: 'capability', terms: ['single sign-on'] }],
  objections: [], vocabulary: { uses: [], avoids: [] },
};

const raw: RawPage = {
  declaredLanguage: 'en', viewport: { width: 800, height: 600 }, truncated: false,
  items: [
    { kind: 'heading', level: 1, landmark: 'main', text: 'Reports for your operations team' },
    { kind: 'text', landmark: 'main', text: 'You can read and share the daily reports with the people on your team.' },
    { kind: 'link', landmark: 'main', text: 'Start your trial', href: '#missing', prominent: true, leadsSomewhere: false },
  ],
};

describe('content in an approved UX audit', () => {
  it('stays opt-in and emits observed defects separately from audience hypotheses', async () => {
    const w = await world();
    const read = vi.fn(async () => raw);
    w.audit.content = { read, icp: async () => undefined };
    const start = async (settings: unknown) => {
      const { ref } = await w.review(['/'], 'alpha', settings, w.runs, 'ux_audit');
      await w.runs.start(ref, 1);
      await w.until(ref.planId, over);
    };
    await start({ watchSeconds: 1 });
    expect(read).not.toHaveBeenCalled();
    await start({ watchSeconds: 1, contentProfile: profile });
    expect(read).toHaveBeenCalledTimes(1);
    const snapshot = w.reports.at(-1)?.snapshot;
    expect(snapshot?.defects).toEqual(expect.arrayContaining([expect.objectContaining({ rule: 'content-dead-cta', state: 'confirmed' })]));
    expect(snapshot?.hypotheses).toEqual(expect.arrayContaining([expect.objectContaining({
      rule: 'content-topic-missing', state: 'hypothesis', audiences: ['Operations teams'],
    })]));
  });

  it('records an unavailable project ICP without reading the page for a different audience', async () => {
    const w = await world();
    const read = vi.fn(async () => raw);
    const icp = vi.fn(async () => undefined);
    w.audit.content = { read, icp };
    const choice = { id: 'ops', version: 'v1', locale: 'en-GB', stage: 'exploring' };
    const { ref } = await w.review(['/'], 'alpha', { watchSeconds: 1, contentIcp: choice }, w.runs, 'ux_audit');
    await w.runs.start(ref, 1);
    await w.until(ref.planId, over);
    expect(icp).toHaveBeenCalledWith(w.ids.alpha, choice);
    expect(read).not.toHaveBeenCalled();
    expect(w.reports.at(-1)?.snapshot.untested).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'content-coverage', state: 'untested' }),
    ]));
  });
});

it('uses only supported and explicit phrases from a local page audience', () => {
  const choice = { id: 'ops', version: 'v1', locale: 'en-GB', stage: 'comparing' } as const;
  expect(audienceFromIcp(choice, 'Operations', { goals: ['single sign-on', 'single sign-on', 'SOC 2'], objections: ['data residency'] }))
    .toMatchObject({ version: 'v1', goals: [{ text: 'single sign-on', terms: ['single sign-on'] }], objections: [{ text: 'data residency' }] });
  expect(audienceFromIcp(choice, 'Operations', { roles: ['Managers'] })).toBeUndefined();
});
