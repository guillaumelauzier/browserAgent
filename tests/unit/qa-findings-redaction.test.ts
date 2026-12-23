/**
 * #354: nothing private reaches a stored or exported finding. Every secret is
 * synthetic and generated or assembled at run time. Fixture results only; this
 * is not live certification.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { scanText } from '../../scripts/privacy-scan.mjs';
import { scanText as scanPrivate } from '../../scripts/privateScan.mjs';
import { newProjectKey, type RawEvidence, type RawObservation } from '../../src/qa/findings/contract';
import { buildSnapshot, type FindingSnapshot } from '../../src/qa/findings/group';
import { WITHHELD_REASONS, redactObservation, redactOverride, restoreObservation, sealDerived, type RedactedObservation } from '../../src/qa/findings/redact';
import { restoreSnapshot, serializeSnapshot } from '../../src/qa/findings/snapshot';
import { UNKNOWN_ROUTE, redactText, routeTemplate, valueMask } from '../../src/qa/findings/text';
import { forgetConfiguredUrls, rememberConfiguredUrl } from '../../src/shared/privacy/redaction';
import { kept, raw, seeded } from '../fixtures/qa/observations';
import { CANARIES, j } from '../privacyCanaries';

afterEach(forgetConfiguredUrls);

const SEEDS = 12;
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';
const ALNUM = LOWER + LOWER.toUpperCase() + DIGITS;

/** One random secret of each kind: the text a page shows, and the parts that must not survive. */
function secrets(rnd: () => number): { shown: string; parts: string[] }[] {
  const pick = (from: string, n: number) => Array.from({ length: n }, () => from[Math.floor(rnd() * from.length)]).join('');
  const word = (n = 9) => pick(LOWER, n);
  const one = (shown: string, ...parts: string[]) => ({ shown, parts: parts.length ? parts : [shown] });
  const [user, host, token, path, short] = [word(), word(), pick(ALNUM, 40), word(12), pick(ALNUM, 7)];
  const phone = `${pick('23456789', 3)} ${pick('23456789', 3)} ${pick(DIGITS, 4)}`;
  return [
    one(`${user}@${host}.example.com`, user, host),
    one(`+1 ${phone}`, phone),
    one(phone.replace(/ /g, '.')),
    one(j('gh', 'p_', token.slice(0, 36)), token.slice(0, 36)),
    one(j('sk-', 'proj-', token.slice(0, 30)), token.slice(0, 30)),
    one(j('Bear', 'er ', token), token),
    one(`password: ${short}`, short),
    one(`https://${host}.example.test/x?email=${user}&t=${token}`, host, user, token),
    one(`https://${host}.example.test/invite/${path}#${token}`, host, path, token),
    one(`https://${user}:${path}@${host}.example.test/`, user, path, host),
    one(`${host}.example.test/reset/${path}`, host, path),
    one(j('https://docs.', 'google.com/document/d/', token, '/edit'), token),
    one(j('https://chat', 'gpt.com/c/', token.slice(0, 20)), token.slice(0, 20)),
    one(`/search?q=${user}`, user),
  ];
}

/** Every text a checker can fill in, with a setter. */
const TEXT_FIELDS: [string, (s: string) => Partial<RawObservation>][] = [
  ['id', (s) => ({ id: s })],
  ['runId', (s) => ({ runId: s })],
  ['projectKey', (s) => ({ projectKey: s })],
  ['component', (s) => ({ component: s })],
  ['rule', (s) => ({ rule: s })],
  ['failureCondition', (s) => ({ failureCondition: `Form shows ${s} after saving` })],
  ['title', (s) => ({ title: `Page shows ${s}.` })],
  ['build', (s) => ({ build: s })],
  ['url', (s) => ({ url: s.startsWith('http') ? s : `https://shop.example.test/customer/${encodeURIComponent(s)}?v=${encodeURIComponent(s)}` })],
  ['viewport', (s) => ({ viewport: { width: 1, height: 1, name: s } })],
  ['locale', (s) => ({ locale: s })],
  ['userState', (s) => ({ userState: `signed in as ${s}` })],
  ['expected', (s) => ({ expected: `(${s})` })],
  ['actual', (s) => ({ actual: `"${s}", then ${s}` })],
  ['steps', (s) => ({ steps: [`Type ${s}`, s] })],
  ['audience', (s) => ({ audience: { label: s, reach: 'some' } })],
  ['workaround', (s) => ({ workaround: `Write to ${s}` })],
  ['severity', (s) => ({ severity: { level: 'low', rationale: `Shows ${s}` } })],
  ['acceptanceTest', (s) => ({ acceptanceTest: `No ${s}` })],
  ['formValues', (s) => ({ formValues: [{ field: s, value: s }], actual: s })],
  ['evidence text', (s) => ({ evidence: [{ kind: 'text', ref: 'log-1', text: `line one\nline ${s} two` }] })],
  ['evidence ref', (s) => ({ evidence: [{ kind: 'text', ref: s, text: 'fine' }] })],
  ['image note', (s) => ({ evidence: [{ kind: 'image', ref: 'shot-1', note: s, regions: [], mask: { sourceRef: 'shot-1', maskedRef: 'shot-1-masked', covered: [] } }] })],
  ['image refs', (s) => ({ evidence: [{ kind: 'image', ref: s, note: '', regions: [], mask: { sourceRef: s, maskedRef: s, covered: [] } }] })],
  ['other evidence', (s) => ({ evidence: [{ kind: 'other', ref: s }] })],
];

describe('no secret survives in any field (#354)', () => {
  it('seeded random secrets in every text field leave no raw value in the serialised output', async () => {
    let cases = 0;
    let exported = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rnd = seeded(seed);
      for (const secret of secrets(rnd)) {
        for (const [field, set] of TEXT_FIELDS) {
          cases++;
          const r = redactObservation(raw(set(secret.shown)));
          const out = r.ok ? serializeSnapshot(await buildSnapshot([r.value])) : r.reason;
          if (r.ok) exported++;
          for (const part of secret.parts) expect(out.toLowerCase().includes(part.toLowerCase()), `seed ${seed}, ${field}, ${secret.shown}`).toBe(false);
        }
      }
    }
    expect(cases).toBe(SEEDS * 14 * TEXT_FIELDS.length);
    // Most fields must keep the observation; otherwise the test would pass by refusing everything.
    expect(exported).toBeGreaterThan(cases / 2);
  }, 60_000);

  it('the repository privacy scanners find nothing in an export made from every scanner canary', async () => {
    const observations = Object.values(CANARIES).map((c, i) => kept({ id: `obs-${i}`, failureCondition: `Page shows ${c}`, actual: c, steps: [`Open ${c} now`], evidence: [{ kind: 'text', ref: 'log-1', text: c }] }));
    const json = serializeSnapshot(await buildSnapshot(observations));
    expect(scanText(json, 'export.json')).toEqual([]);
    expect(scanPrivate(json, { canaries: Object.values(CANARIES) })).toEqual([]);
  });

  it('customer data in form values is removed from every text, whole and by word; field names stay', () => {
    const o = kept({
      formValues: [{ field: 'Full name', value: 'Avery Fictional' }, { field: 'City', value: 'Ys' }],
      url: 'https://shop.example.test/hello/avery-fictional',
      title: 'Welcome, AVERY',
      actual: 'Shows Avery Fictional from Ys, and analysis',
      steps: ['Type Fictional'],
    });
    expect(JSON.stringify(o)).not.toMatch(/avery|fictional|\bys\b/i);
    expect(o.actual).toBe('Shows [customer-data] from [customer-data], and analysis');
    expect(o.formFields).toEqual(['City', 'Full name']);
    expect(o.route).toBe('/hello/:id');
  });

  it('does not lose a secret at a cut edge, hidden characters or look-alike forms', () => {
    const email = j('avery.', 'fictional', '@', 'example.com');
    for (let pad = 980; pad <= 1010; pad++) expect(redactText(`${'x '.repeat(pad / 2)}${email}`, 1000)).not.toContain('avery');
    for (let pad = 4150; pad <= 4205; pad++) expect(redactText(`${'. '.repeat(pad / 2)}${email}`, 1000)).not.toContain('avery');
    expect(redactText('avery\u200b@example\u202e.com', 100)).toBe('[email]');
    expect(redactText('avery＠example.com', 100)).toBe('[email]');
    expect(redactText('avéry@éxample.com', 100)).toBe('[email]');
    expect(redactText('call ٤١٥ ٥٥٥ ٠١٠٠', 100)).toBe('call [phone]');
    expect(redactText('Cookie: sid=abc; theme=dark', 100)).toBe('Cookie: [redacted]');
    expect(redactText('Authorization: Digest username="avery"', 100)).toBe('Authorization: [redacted]');
    expect(redactText('session_id=abcdef and token: 12ab', 100)).toBe('session_id=[redacted] and token: [redacted]');
    expect(redactText('x'.repeat(9_000), 100)).toBe('[withheld]');
  });

  it('untrusted text is bounded and has no control or bidi characters', () => {
    const o = kept({ title: `a\u0000b\u202ec\n${'long '.repeat(1000)}`, steps: Array.from({ length: 99 }, (_, i) => `Step ${i}`) });
    expect(o.title.length).toBeLessThanOrEqual(160);
    expect(o.title.startsWith('a bc long')).toBe(true);
    expect(o.steps).toHaveLength(30);
    expect(o.steps.at(-1)).toBe('(70 more steps not kept)');
  });

  it('ordinary diagnostic text is left as it is', () => {
    for (const t of ['HTTP 404 on 3 of 12 images', 'Contrast is 2.9:1, needs 4.5:1', 'Broken since 2026-12-23 10:25', 'The “Save” button is clipped at 390x844', 'WCAG 1.4.3', 'Basic information section is hidden', 'Token expiration notice is clipped', 'Open /pricing, then /product/:id.', 'checkoutFormSubmitButtonPrimary']) expect(redactText(t, 200)).toBe(t);
    expect(redactText('Go to https://shop.example.test/pricing.', 200)).toBe('Go to [link /pricing].');
  });
});

describe('images need a complete masking report (#354)', () => {
  const box = { x: 10, y: 10, width: 50, height: 20 };
  const image = (over: Partial<Extract<RawEvidence, { kind: 'image' }>>): RawEvidence => ({ kind: 'image', ref: 'shot-1', note: 'Form', regions: [box], mask: { sourceRef: 'shot-1', maskedRef: 'shot-1m', covered: [{ x: 0, y: 0, width: 100, height: 100 }] }, ...over });
  const result = (e: RawEvidence) => kept({ evidence: [e] }).evidence[0]!;

  it('keeps only the masked copy when every region was covered', () => {
    expect(result(image({}))).toEqual({ kind: 'image', ref: 'shot-1m', note: 'Form', maskedRegions: 1 });
  });

  it.each([
    ['regions-unknown', image({ regions: 'unknown' })],
    ['regions-unknown', image({ regions: [{ ...box, width: Number.NaN }] })],
    ['not-masked', image({ mask: undefined })],
    ['not-masked', image({ regions: [], mask: undefined })],
    ['not-masked', image({ mask: { sourceRef: 'shot-2', maskedRef: 'shot-1m', covered: [box] } })],
    ['mask-incomplete', image({ mask: { sourceRef: 'shot-1', maskedRef: 'shot-1m', covered: [{ ...box, width: 49 }] } })],
    ['mask-incomplete', image({ mask: { sourceRef: 'shot-1', maskedRef: 'shot-1', covered: [box] } })],
    ['unsafe-reference', image({ ref: 'https://shots.example.test/1.png' })],
    ['unsupported-kind', { kind: 'other', ref: 'network-1' }],
    ['unsupported-kind', { kind: 'video', ref: 'clip-1' } as unknown as RawEvidence],
  ] as const)('withholds the image otherwise: %s', async (reason, evidence) => {
    expect(result(evidence)).toEqual({ kind: 'withheld', reason });
    const finding = (await buildSnapshot([kept({ evidence: [evidence] })])).defects[0]!;
    expect(finding.withheldEvidence).toEqual([WITHHELD_REASONS[reason]]);
  });

  it('says when evidence was left out for its number', () => {
    const many = Array.from({ length: 25 }, (_, i): RawEvidence => ({ kind: 'text', ref: `log-${i}`, text: 'line' }));
    expect(kept({ evidence: many }).evidence).toHaveLength(20);
    expect(kept({ evidence: many }).evidence.at(-1)).toEqual({ kind: 'withheld', reason: 'too-many' });
  });
});

describe('unredacted data cannot be grouped or exported (#354)', () => {
  it('is refused by the types and at run time', async () => {
    // @ts-expect-error a raw observation is not a redacted one
    await expect(buildSnapshot([raw()])).rejects.toThrow('redacted');
    // A copy keeps the brand in the type system, so the run-time check has to catch it.
    const forged: RedactedObservation = { ...kept(), actual: 'x' };
    await expect(buildSnapshot([forged])).rejects.toThrow('redacted');
    const snapshot = await buildSnapshot([kept()]);
    expect(() => serializeSnapshot(structuredClone(snapshot) as FindingSnapshot)).toThrow('Restore it first');
    expect(() => {
      (snapshot.defects[0] as { title: string }).title = 'changed';
    }).toThrow(TypeError);
    expect(() => sealDerived({ note: j('avery', '@', 'example.com') }, [kept()])).toThrow('not redacted');
  });

  it('stored data is checked again: it round-trips, and altered records are left out', async () => {
    const change = redactOverride({ fingerprint: `qaf1_${'0'.repeat(32)}`, from: 'P1', to: 'P2', reason: 'Seen by few', reviewer: 'QA lead', at: 5 });
    if (!change.ok) throw new Error(change.reason);
    const json = serializeSnapshot(await buildSnapshot([kept(), kept({ id: 'obs-2', url: 'nonsense', build: 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0', steps: Array(40).fill('Go') as string[] })], [change.value]));
    const back = await restoreSnapshot(json);
    if (!back.ok) throw new Error(back.reason);
    expect(back.refused).toEqual([]);
    expect(serializeSnapshot(back.snapshot)).toBe(json);

    const stored = JSON.parse(json) as { observations: Record<string, unknown>[] };
    stored.observations[0]!.actual = j('avery', '@', 'example.com');
    stored.observations[1]!.rawHtml = '<p>';
    const altered = await restoreSnapshot(JSON.stringify(stored));
    if (!altered.ok) throw new Error(altered.reason);
    expect(altered.refused).toHaveLength(2);
    expect(altered.refused.join()).not.toContain('avery');
    expect(altered.snapshot.defects).toEqual([]);

    expect(await restoreSnapshot('{')).toMatchObject({ ok: false });
    expect(await restoreSnapshot('{"schema":"qa-findings/2","observations":[],"overrides":[]}')).toMatchObject({ ok: false });
    expect(restoreObservation(null)).toMatchObject({ ok: false });
  });

  it('an export stops when an address became private after the finding was made', async () => {
    const snapshot = await buildSnapshot([kept({ actual: 'Opens notes.example.test' }), kept({ id: 'obs-2', actual: 'See /team-room/plan' })]);
    expect(serializeSnapshot(snapshot)).toContain('team-room');
    rememberConfiguredUrl('https://team-room/plan');
    expect(() => serializeSnapshot(snapshot)).toThrow('not exported');
  });

  it('refuses malformed observations without repeating their content', () => {
    const bad: Partial<RawObservation>[] = [{ failures: 4 }, { attempts: -1 }, { attempts: 1.5 }, { component: '' }, { failureCondition: '  ' }, { projectKey: 'northwind-shop' }, { severity: { level: 'huge' as 'low', rationale: 'x' } }, { steps: undefined }, { observedAt: Number.NaN }];
    for (const b of bad) {
      const r = redactObservation(raw(b));
      expect(r.ok, JSON.stringify(b)).toBe(false);
      if (!r.ok) expect(r.reason).not.toMatch(/northwind|huge/);
    }
    expect(redactObservation(raw({ projectKey: newProjectKey() })).ok).toBe(true);
  });
});

describe('route templates (#354)', () => {
  it.each([
    ['https://a.example.test/product/1?x=1#y', '/product/:id'],
    ['/product/2', '/product/:id'],
    ['/product/blue-chair', '/product/:id'],
    ['/products/new', '/products/new'],
    ['/product/:slug', '/product/:id'],
    ['/en-GB/pricing/', '/en-GB/pricing'],
    ['/checkout/step-1', '/checkout/step-1'],
    ['/checkout/step-2', '/checkout/step-2'],
    ['/x/3f2504e0-4f89-41d3-9a0c-0305e82c3301/edit', '/x/:id/edit'],
    ['/x/avery%40example.com', '/x/:id'],
    ['/', '/'],
    ['', UNKNOWN_ROUTE],
    ['//evil.example.test/a', UNKNOWN_ROUTE],
    ['data:text/html,hi', UNKNOWN_ROUTE],
    ['/bad/%E0%A4%A', UNKNOWN_ROUTE],
  ])('%s → %s', (address, route) => {
    expect(routeTemplate(address)).toBe(route);
    if (route !== UNKNOWN_ROUTE) expect(routeTemplate(route)).toBe(route);
  });

  it('hides a form value in the path', () => {
    expect(routeTemplate('/hello/avery-roe', valueMask(['Avery Roe'], true))).toBe('/hello/:id');
  });
});
