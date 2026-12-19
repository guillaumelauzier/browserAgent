import { describe, expect, it } from 'vitest';
import { collectDomains, decideVerdict, isManualVerdict, matchClaim, normaliseForMatch, sameSite, sourceClaims } from '../../src/research/sourceCheck';
import { checkSourceUrl } from '../../src/research/sources';

/* Synthetic fixtures only: example.* hosts and invented text. */

describe('source claims next to a link', () => {
  const text = [
    'Storage costs fell: "Synthetic battery costs fell by forty percent in the example year" (https://data.example.org/costs#t1).',
    '',
    'Another paragraph cites https://journal.example.org/paper with “a curly quoted synthetic finding about turbines”.',
    '> A blockquoted synthetic sentence that is long enough',
    '',
    'Unrelated "quote that belongs to no link at all, synthetic".',
    '',
    'Short "yes" next to https://data.example.org/costs is no claim.',
  ].join('\n');

  it('takes quotes and blockquotes from the paragraph carrying the link (canonical match)', () => {
    expect(sourceClaims(text, 'https://data.example.org/costs')).toEqual(['Synthetic battery costs fell by forty percent in the example year']);
    expect(sourceClaims(text, 'https://journal.example.org/paper')).toEqual(['a curly quoted synthetic finding about turbines', 'A blockquoted synthetic sentence that is long enough']);
  });

  it('has no claim for a link that is not in the text or has nothing quoted', () => {
    expect(sourceClaims(text, 'https://other.example.org/')).toEqual([]);
    expect(sourceClaims('See https://data.example.org/costs for details.', 'https://data.example.org/costs')).toEqual([]);
  });

  it('does not treat a quoted URL as a claim and caps the number of claims', () => {
    expect(sourceClaims('"https://data.example.org/costs"', 'https://data.example.org/costs')).toEqual([]);
    const many = Array.from({ length: 8 }, (_, i) => `"synthetic claim number ${i} here"`).join(' ');
    expect(sourceClaims(`${many} https://data.example.org/costs`, 'https://data.example.org/costs')).toHaveLength(5);
  });
});

describe('matching quoted text on a page', () => {
  const page = 'Header\n\nIn the example year, synthetic   battery costs fell by forty percent — according to the Example Agency.\nFooter';

  it('normalises case, whitespace, punctuation and typographic quotes', () => {
    expect(normaliseForMatch('  “Hello,”  WORLD’s — end. ')).toBe("hello world s end");
    expect(matchClaim(page, 'Synthetic Battery costs fell, by forty percent')).toMatchObject({ matched: true, score: 1 });
    expect(matchClaim(page, 'Synthetic Battery costs fell, by forty percent').excerpt).toContain('synthetic battery costs fell by forty percent');
  });

  it('tolerates small edits within the threshold, not rewording', () => {
    // 7 of 8 words present together.
    const fuzzy = matchClaim(page, 'synthetic battery costs dropped by forty percent according', 0.85);
    expect(fuzzy.matched).toBe(true);
    expect(fuzzy.score).toBeCloseTo(7 / 8);
    expect(matchClaim(page, 'synthetic battery costs dropped by forty percent according', 0.95).matched).toBe(false);
    expect(matchClaim(page, 'wind turbine blades are recycled into synthetic benches').matched).toBe(false);
    // Words spread over the page do not count: they must appear together.
    expect(matchClaim(`header ${'filler '.repeat(50)} costs ${'filler '.repeat(50)} battery`, 'battery costs synthetic fell').matched).toBe(false);
    expect(matchClaim('', 'anything synthetic here').matched).toBe(false);
    expect(matchClaim(page, '!!!').matched).toBe(false);
  });
});

describe('verdict rules', () => {
  const claims = ['synthetic battery costs fell by forty percent'];
  it('checked when every quote is on the page, with evidence', () => {
    const v = decideVerdict({ kind: 'loaded', status: 200, text: 'Synthetic battery costs fell by forty percent.' }, claims);
    expect(v).toMatchObject({ outcome: 'match', state: 'verified', score: 1 });
    expect(v.evidence).toContain('synthetic battery costs');
  });
  it('disputed when the page is missing, errors or lacks any quote', () => {
    expect(decideVerdict({ kind: 'loaded', status: 404, text: 'not found' }, claims)).toMatchObject({ outcome: 'unreachable', state: 'disputed', reason: 'The page answered HTTP 404.' });
    expect(decideVerdict({ kind: 'unreachable', detail: 'the browser showed an error page.' }, claims)).toMatchObject({ outcome: 'unreachable', state: 'disputed' });
    expect(decideVerdict({ kind: 'loaded', text: 'A different synthetic page.' }, claims)).toMatchObject({ outcome: 'no_match', state: 'disputed' });
    expect(decideVerdict({ kind: 'loaded', text: 'Synthetic battery costs fell by forty percent.' }, [...claims, 'a second synthetic passage that is absent'])).toMatchObject({ outcome: 'no_match', state: 'disputed', reason: 'Quoted text not found on the page: "a second synthetic passage that is absent"' });
  });
  it('gives no verdict for a reachable page with nothing quoted', () => {
    const v = decideVerdict({ kind: 'loaded', status: 200, text: 'Anything' }, []);
    expect(v.outcome).toBe('no_claim');
    expect(v.state).toBeUndefined();
  });
  it('treats user verdicts (and legacy verdicts without `by`) as manual', () => {
    expect(isManualVerdict({ state: 'verified', at: 1 })).toBe(true);
    expect(isManualVerdict({ state: 'disputed', at: 1, by: 'user' })).toBe(true);
    expect(isManualVerdict({ state: 'verified', at: 1, by: 'auto' })).toBe(false);
    expect(isManualVerdict({ state: 'unverified' })).toBe(false);
    expect(isManualVerdict(undefined)).toBe(false);
  });
});

describe('sites a check would open', () => {
  it('lists distinct public hosts and drops private, local and non-web links', () => {
    expect(
      collectDomains([
        'https://data.example.org/a',
        'https://DATA.example.org/b',
        'http://journal.example.com/x',
        'http://127.0.0.1:4173/fixture',
        'http://192.168.0.1/synthetic',
        'file:///etc/synthetic',
        'http://localhost/x',
        'not a url',
      ]),
    ).toEqual(['data.example.org', 'journal.example.com']);
  });
  it('accepts an exact allowed origin only when the policy lists it (test builds)', () => {
    const policy = { allowOrigins: ['http://127.0.0.1:4173'] };
    expect(collectDomains(['http://127.0.0.1:4173/fixture', 'http://127.0.0.1:9/other'], policy)).toEqual(['127.0.0.1']);
    expect(checkSourceUrl('http://127.0.0.1:9/other', policy)).toEqual({ ok: false, reason: 'private_host' });
    expect(checkSourceUrl('http://127.0.0.1:4173/fixture')).toEqual({ ok: false, reason: 'private_host' });
  });
  it('same site allows only www. and case differences', () => {
    expect(sameSite('www.example.org', 'example.org')).toBe(true);
    expect(sameSite('EXAMPLE.org', 'example.org.')).toBe(true);
    expect(sameSite('evil.example.net', 'example.org')).toBe(false);
  });
});
