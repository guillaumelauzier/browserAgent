/** #357: runs the extension made itself, and what the retest setup says about them. No browser. */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { RUNTIME_TEST_VERSION } from '../../src/qa/retest/runner';
import { PROJECT } from '../fixtures/qa/observations';
import { ORIGIN, SETUP, START, retestHarness, savedRun } from '../fixtures/qa/retestHarness';

const own = async (setup = {}, observations: Parameters<typeof savedRun>[2] = [{ build: 'build-41' }]) => {
  const h = await retestHarness([{}], { testVersion: RUNTIME_TEST_VERSION, ...setup });
  const run = await savedRun('own-1', START, observations);
  await h.runs.saveRun(run);
  await h.service.recordOwn(run);
  return { ...h, run, recorded: await h.store.conditions('own-1') };
};

describe('a run of the extension', () => {
  it('gets its conditions from the setup when every page showed its build', async () => {
    const { audienceId, audienceVersion, environment } = SETUP;
    expect((await own()).recorded).toMatchObject({ environment, origin: ORIGIN, audienceId, audienceVersion, testVersion: RUNTIME_TEST_VERSION, locale: '', buildConfirmed: true });
  });
  it.each([
    ['a page showed no build', {}, [{ build: 'build-41' }, { build: 'not stated', rule: 'other' }]],
    ['nothing was checked', {}, [{ build: 'build-41', attempts: 0, failures: 0 }]],
    ['the setup is for another test version', { testVersion: 't1' }, [{ build: 'build-41' }]],
  ] as const)('gets none when %s', async (_n, setup, observations) => {
    expect((await own(setup, [...observations])).recorded).toBeUndefined();
  });
  it('keeps what the owner recorded', async () => {
    const h = await own();
    const mine = { ...h.recorded!, audienceVersion: '9' };
    await h.service.saveConditions('own-1', mine);
    await h.service.recordOwn(h.run);
    expect(await h.store.conditions('own-1')).toMatchObject({ audienceVersion: '9' });
  });
  it('is not retested when its build is not known, so nothing can be called fixed', async () => {
    const h = await retestHarness([{ build: 'not stated' }]);
    const input = { runId: 'run-1', fingerprint: h.fingerprint, build: 'build-42' };
    const p = await h.service.plan(input);
    expect(p.problem).toBe('The build is not known.');
    await expect(h.service.start(input, p.digest)).rejects.toThrow('could not be compared');
    expect(h.requests).toEqual([]);
  });
});

it('the build is looked for only on the site of the setup', async () => {
  const { service } = await retestHarness();
  expect(await service.markerFor(PROJECT, `${ORIGIN}/shop`)).toBe('build');
  expect(await service.markerFor(PROJECT, 'https://other.example.test/')).toBeUndefined();
  expect(await service.markerFor(`qp_${'0'.repeat(32)}`, `${ORIGIN}/`)).toBeUndefined();
});
