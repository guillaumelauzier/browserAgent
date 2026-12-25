/** #357: the decision, the conditions, the address and the choice of checks. Pure, synthetic. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildSnapshot } from '../../src/qa/findings/group';
import { PASSES_NEEDED, PASSES_NEEDED_INTERMITTENT, combine, decide, type Facts, type RetestOutcome } from '../../src/qa/retest/outcome';
import { isOnOrigin, parseOrigin } from '../../src/qa/retest/origin';
import { PIN_LABELS, isBuildName, sameBuild, type PinName, type Pins } from '../../src/qa/retest/pins';
import { PROBLEMS, type Problem } from '../../src/qa/retest/runner';
import { itemId, selectChecks } from '../../src/qa/retest/selection';
import { CONDITIONS, ORIGIN, observation } from '../fixtures/qa/retestHarness';

const pins: Pins = { build: 'build-41', environment: 'staging', origin: ORIGIN, locale: 'en-GB', viewport: '390x844', audience: 'buyers 2', userState: 'anonymous', testVersion: 't1' };
const facts = (over: Partial<Facts> = {}): Facts => ({ before: pins, after: { ...pins, build: 'build-42' }, intermittent: false, confirmed: true, passes: 2, failures: 0, unproven: 0, earlier: { fixed: false, passes: 0, failures: 0 }, ...over });
const original = { after: pins };
const fixedBefore = { fixed: true, passes: 0, failures: 0 };

describe('outcome', () => {
  const table: [string, Partial<Facts>, RetestOutcome][] = [
    ['enough passes on a new build', {}, 'fixed'],
    ['enough passes again after an earlier fix', { earlier: fixedBefore }, 'fixed'],
    ['one pass is not enough', { passes: PASSES_NEEDED - 1 }, 'not-verified'],
    ['two passes after an intermittent finding', { intermittent: true }, 'not-verified'],
    ['one short after an intermittent finding', { intermittent: true, passes: PASSES_NEEDED_INTERMITTENT - 1 }, 'not-verified'],
    ['enough passes after an intermittent finding', { intermittent: true, passes: PASSES_NEEDED_INTERMITTENT }, 'fixed'],
    ['nothing ran', { passes: 0 }, 'not-verified'],
    ['a pass without evidence', { unproven: 1 }, 'not-verified'],
    ['build not confirmed', { confirmed: false }, 'not-verified'],
    ['build not confirmed, failing', { confirmed: false, passes: 0, failures: 2 }, 'not-verified'],
    ['fails', { passes: 0, failures: 2 }, 'still-failing'],
    ['fails after an earlier fix', { passes: 0, failures: 2, earlier: fixedBefore }, 'regression'],
    ['passes and fails', { passes: 4, failures: 1 }, 'flaky'],
    ['passes and fails after an earlier fix', { passes: 1, failures: 1, earlier: fixedBefore }, 'flaky'],
    ['passes where it failed in an earlier retest of this build', { earlier: { fixed: false, passes: 0, failures: 1 } }, 'flaky'],
    ['fails where it passed in an earlier retest of this build', { passes: 0, failures: 2, earlier: { fixed: true, passes: 2, failures: 0 } }, 'flaky'],
    ['passes on the original build', original, 'unable-to-reproduce'],
    ['too few passes on the original build', { ...original, passes: 1 }, 'not-verified'],
    ['fails on the original build', { ...original, passes: 0, failures: 2 }, 'still-failing'],
    ['fails on the original build after a fix on another', { ...original, passes: 0, failures: 2, earlier: fixedBefore }, 'still-failing'],
    ['passes and fails on the original build', { ...original, passes: 1, failures: 1 }, 'flaky'],
    ['new build not known', { after: { ...pins, build: 'unknown' } }, 'changed-baseline'],
    ['old build not known', { before: { ...pins, build: '' } }, 'changed-baseline'],
  ];
  it.each(table)('%s', (_name, over, expected) => {
    expect(decide(facts(over)).outcome).toBe(expected);
  });

  it.each(Object.keys(PROBLEMS) as Problem[])('nothing is decided when the path was not completed: %s', (problem) => {
    for (const over of [{}, { passes: 0, failures: 2 }, original]) expect(decide(facts({ ...over, problem }))).toEqual({ outcome: 'not-verified', reason: PROBLEMS[problem] });
  });

  it.each((Object.keys(PIN_LABELS) as PinName[]).filter((p) => p !== 'build'))('a changed or missing %s is a changed baseline and is named', (pin) => {
    const changed = (value: string, side: 'before' | 'after') => decide(facts({ [side]: { ...facts()[side], [pin]: value } }));
    for (const over of [changed('other', 'after'), changed('other', 'before')]) expect(over).toEqual({ outcome: 'changed-baseline', reason: `The ${PIN_LABELS[pin]} is different.` });
    for (const over of [changed('', 'after'), changed('', 'before')]) expect(over).toEqual({ outcome: 'changed-baseline', reason: `The ${PIN_LABELS[pin]} is not known.` });
    expect(decide(facts({ before: { ...pins, [pin]: '' }, after: { ...pins, build: 'build-42', [pin]: '' } })).outcome).toBe('changed-baseline');
  });

  it('is fixed in no other case: every combination of the inputs', () => {
    let fixed = 0;
    for (const passes of [0, 1, 2, 5])
      for (const failures of [0, 1])
        for (const unproven of [0, 1])
          for (const confirmed of [true, false])
            for (const intermittent of [true, false])
              for (const problem of [undefined, 'login-wall'] as const)
                for (const build of ['build-41', 'build-42', 'unknown'])
                  for (const earlierFailures of [0, 1])
                    for (const locale of ['en-GB', 'fr-FR', '']) {
                      const { outcome } = decide(facts({ passes, failures, unproven, confirmed, intermittent, ...(problem && { problem }), after: { ...pins, build, locale }, earlier: { fixed: false, passes: 0, failures: earlierFailures } }));
                      const proven = passes >= (intermittent ? 5 : 2) && !failures && !unproven && confirmed && !problem && build === 'build-42' && !earlierFailures && locale === 'en-GB';
                      expect(outcome === 'fixed').toBe(proven);
                      if (proven) fixed++;
                    }
    expect(fixed).toBe(3);
  });

  it('a finding is fixed only when it is under all its conditions', () => {
    const d = (outcome: RetestOutcome) => ({ outcome, reason: outcome });
    expect(combine([d('fixed'), d('fixed')]).outcome).toBe('fixed');
    expect(combine([d('fixed')], 1)).toEqual({ outcome: 'not-verified', reason: PROBLEMS['left-out'] });
    expect(combine([]).outcome).toBe('not-verified');
    for (const o of ['regression', 'still-failing', 'flaky', 'not-verified', 'changed-baseline', 'unable-to-reproduce'] as const) for (const pair of [[d('fixed'), d(o)], [d(o), d('fixed')]]) expect(combine(pair).outcome).toBe(o);
    expect(combine([d('still-failing')], 1).outcome).toBe('still-failing');
  });
});

describe('builds', () => {
  it('takes a short and a long commit hash as one build, and nothing else', () => {
    const long = 'abc1234def5678900000000000000000abcdef12';
    expect(sameBuild('abc1234', long)).toBe(true);
    for (const [a, b] of [['build-4', 'build-41'], ['1234567', '12345678'], ['abc123', long], ['ABC1234', 'abc1234'], ['1.2', '1.2.0']]) expect(sameBuild(a!, b!)).toBe(false);
  });
  it('refuses names that say nothing, and text', () => {
    for (const b of ['build-41', '1.4.2', 'abc1234', '2026.01.10+7']) expect(isBuildName(b)).toBe(true);
    for (const b of ['', 'unknown', 'not stated', 'Not known', 'not set', 'latest', 'None', 'n/a', 'build 41', 'a b', '<b>', 'x'.repeat(65), 'https://evil.example.test', 'fixes #1', 41, null, undefined, ['build-41']]) expect(isBuildName(b)).toBe(false);
  });
});

describe('site address', () => {
  it('takes an exact origin only', () => {
    expect(parseOrigin(' https://Staging.example.test/ ')).toBe(ORIGIN);
    expect(parseOrigin('http://staging.example.test:8080')).toBe('http://staging.example.test:8080');
    for (const v of ['', 'staging.example.test', 'https://', `${ORIGIN}/path`, `${ORIGIN}?a=1`, `${ORIGIN}#x`, 'https://user@staging.example.test', 'https://*.example.test', 'ftp://staging.example.test', 'javascript:alert(1)', 'file:///etc', 'https://staging.example.test.', 'https://staging.example.test\\@evil.test', 'https://www.linkedin.com', 'https://linkedin.com/', null, 7]) expect(parseOrigin(v)).toBeUndefined();
  });
  it('does not take a look-alike for it', () => {
    for (const v of [ORIGIN, `${ORIGIN}/checkout?x=1#y`, `${ORIGIN}:443/`]) expect(isOnOrigin(v, ORIGIN)).toBe(true);
    for (const v of [
      'http://staging.example.test/',
      `${ORIGIN}:8443/`,
      'https://owner@staging.example.test/',
      `${ORIGIN}.evil.test/`,
      'https://staging.example.test@evil.test/',
      'https://evil.test/https://staging.example.test/',
      'https://evil.test?https://staging.example.test',
      'https://staging-example.test/',
      'https://xstaging.example.test/',
      'https://www.staging.example.test/',
      'https://example.test/',
      'https://staging.example.test./',
      'https://staging.ex\u0430mple.test/',
      'https:\\\\staging.example.test\\',
      ' https://staging.example.test/',
      '//staging.example.test/',
      'blob:https://staging.example.test/1',
      '',
      undefined,
    ])
      expect(isOnOrigin(v, ORIGIN)).toBe(false);
  });
});

describe('choice of checks', () => {
  const at = (component: string, over: Parameters<typeof observation>[0] = {}) => observation({ id: `o-${component}`, component, title: component, impact: { blocksCriticalPath: false, accessibilityBarrier: false }, ...over });
  const steps = (n: number) => Array.from({ length: n }, (_, i) => `Step ${i}`);

  it('takes the shortest failing path first, then the same component, route and blockers, and lists the rest', async () => {
    const { defects } = await buildSnapshot([
      at('cart', { id: 'a', steps: steps(5), impact: { blocksCriticalPath: true, accessibilityBarrier: false } }),
      at('cart', { id: 'b', steps: steps(2), viewport: { width: 1280, height: 800 } }),
      at('cart', { id: 'c', rule: 'other-rule', url: '/basket' }),
      at('header'),
      at('pay', { url: '/pay', impact: { blocksCriticalPath: true, accessibilityBarrier: false } }),
      at('blog', { url: '/news' }),
    ]);
    const target = defects.find((f) => f.component === 'cart' && f.rule === 'save-persists')!;
    const all = selectChecks(defects, CONDITIONS, 10, target.fingerprint);
    expect(all.items.map((i) => `${i.component} ${i.rule} ${i.steps.length}`)).toEqual(['cart save-persists 2', 'cart save-persists 5', 'cart other-rule 3', 'header save-persists 3', 'pay save-persists 3']);
    expect(all.leftOut).toEqual([expect.objectContaining({ title: 'blog', why: 'unrelated' })]);
    const few = selectChecks(defects, CONDITIONS, 3, target.fingerprint);
    expect(few.items).toHaveLength(3);
    expect(few.leftOut.map((l) => [l.title, l.why])).toEqual(expect.arrayContaining([['header', 'limit'], ['pay', 'limit'], ['blog', 'unrelated']]));
    expect(selectChecks(defects, CONDITIONS, 1, target.fingerprint)).toMatchObject({ cut: 1, items: [{ steps: steps(2) }] });
    expect(selectChecks(defects, CONDITIONS, 50).items).toHaveLength(6);
  });

  it('names a check without its build, and passes are not replayed', async () => {
    const [a, b] = await Promise.all(['build-41', 'build-50'].map(async (build) => selectChecks((await buildSnapshot([observation({ build }), observation({ id: 'p', failures: 0, viewport: { width: 1280, height: 800 } })])).defects, CONDITIONS, 9).items));
    expect(a).toHaveLength(1);
    expect(itemId(a![0]!)).toBe(itemId(b![0]!));
  });
});

it('ships with one runner, for the runtime checks and saved journeys', () => {
  const background = readFileSync('extension/background/index.ts', 'utf8');
  expect(background.match(/\brunner: new \w+/g)).toEqual(['runner: new Replays']);
  expect(background).toMatch(/new Replays\(\s*new RuntimeReplay\(/);
  expect(background).toMatch(/new JourneyReplay\(/);
});
