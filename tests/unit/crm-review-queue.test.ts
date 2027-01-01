import { describe, expect, it } from 'vitest';
import { normalizeProfileUrl, profileUrlFromCell } from '../../src/crm/profileUrl';
import { contactIdFor, identityKeys } from '../../src/crm/identity';
import { importReviewQueue, queueCounts, recordOutcome, reopenItem, skipItem, statusText, type ReviewItem } from '../../src/crm/reviewQueue';
import { CrmService } from '../../src/crm/service';
import { CrmStore, emptyCrmState, memoryArea } from '../../src/crm/store';
import type { SheetCell } from '../../src/crm/types';

const NOW = Date.UTC(2026, 11, 1);
const c = (value: string, link?: string): SheetCell => (link ? { value, link } : { value });

describe('normalizeProfileUrl (#71)', () => {
  it.each([
    ['https://www.linkedin.com/in/ada-example', 'https://www.linkedin.com/in/ada-example'],
    ['http://linkedin.com/in/Ada-Example/', 'https://www.linkedin.com/in/ada-example'],
    ['https://fr.linkedin.com/in/ada-example?trk=public_profile&utm_source=x#about', 'https://www.linkedin.com/in/ada-example'],
    ['linkedin.com/in/ada-example/overlay/contact-info/', 'https://www.linkedin.com/in/ada-example'],
    ['  www.linkedin.com/in/ADA_example  ', 'https://www.linkedin.com/in/ada_example'],
    ['https://www.linkedin.com/in/%C3%A9lodie-exemple', 'https://www.linkedin.com/in/%C3%A9lodie-exemple'],
  ])('%s → %s', (input, out) => {
    const r = normalizeProfileUrl(input);
    expect(r.ok && r.url).toBe(out);
  });

  it.each([
    ['', 'empty'],
    ['not a url', 'not a URL'],
    ['javascript:alert(1)//linkedin.com/in/x', 'not an http(s) link'],
    ['https://linkedin.example.com/in/ada', 'not a linkedin.com link'],
    ['https://evil-linkedin.com/in/ada', 'not a linkedin.com link'],
    ['https://www.linkedin.com/company/example-analytics', 'not a profile link (/in/<name>)'],
    ['https://www.linkedin.com/search/results/people/?keywords=ada', 'not a profile link (/in/<name>)'],
    ['https://user:pw@www.linkedin.com/in/ada', 'credentials in URL'],
    ['https://www.linkedin.com:8443/in/ada', 'unexpected port'],
    ['https://www.linkedin.com/in/<script>', 'malformed profile name'],
    ['https://www.linkedin.com/in/%E0%A4%A', 'malformed profile name'],
  ])('rejects %s', (input, reason) => {
    expect(normalizeProfileUrl(input)).toEqual({ ok: false, reason });
  });

  it('prefers the hyperlink target of a link cell over its text', () => {
    const r = profileUrlFromCell(c('Ada Example', 'https://linkedin.com/in/ada-example?trk=x'));
    expect(r.ok && r.url).toBe('https://www.linkedin.com/in/ada-example');
    expect(profileUrlFromCell(c('https://www.linkedin.com/in/ada', 'https://example.test/unrelated')).ok).toBe(true);
  });
});

describe('contact identity', () => {
  it('uses the CRM ID first, the normalized profile second', () => {
    expect(contactIdFor(' C-1 ', 'https://linkedin.com/in/x-y')).toBe('crm:c-1');
    expect(contactIdFor('', 'https://linkedin.com/in/X-Y?trk=1')).toBe('li:x-y');
    expect(contactIdFor(undefined, 'https://example.test')).toBeUndefined();
    expect(identityKeys('C-1', 'https://linkedin.com/in/x-y')).toEqual(['crm:c-1', 'li:x-y']);
  });
});

describe('importReviewQueue (#71)', () => {
  const cols = { crmId: 1, name: 2, profileUrl: 3 };
  const rows: SheetCell[][] = [
    [c('C-1'), c('Ada Example'), c('Ada Example', 'https://www.linkedin.com/in/ada-example')],
    [c(''), c('Bo Sample'), c('https://linkedin.com/in/bo-sample?trk=a')],
    [c(''), c('No Id'), c('')],
    [c(''), c('Bad Link'), c('https://www.linkedin.com/company/acme')],
    [c('C-2'), c('Dup of Bo'), c('linkedin.com/in/BO-SAMPLE')],
    [c(''), c(''), c('')],
    [c('C-3'), c('Cy'), c('https://example.test/not-linkedin')],
  ];

  it('imports hyperlink cells, normalizes links and reports problems', () => {
    const r = importReviewQueue(rows, cols, [], { firstRow: 2, now: NOW });
    expect(r.items.map((i) => [i.id, i.profileUrl, i.rowHint, i.status])).toEqual([
      ['crm:c-1', 'https://www.linkedin.com/in/ada-example', 2, 'pending'],
      ['li:bo-sample', 'https://www.linkedin.com/in/bo-sample', 3, 'pending'],
      ['crm:c-3', undefined, 8, 'pending'],
    ]);
    expect(r.items[2]!.profileUrlProblem).toBe('not a linkedin.com link');
    expect(r.issues).toEqual([
      { row: 4, problem: 'no_identity' },
      { row: 5, problem: 'invalid_profile_url', detail: 'not a profile link (/in/<name>)' },
      { row: 6, problem: 'duplicate' },
      { row: 8, problem: 'invalid_profile_url', detail: 'not a linkedin.com link' },
    ]);
    expect(r.added).toBe(3);
  });

  it('keeps status and history of contacts already in the queue', () => {
    const first = importReviewQueue(rows, cols, [], { firstRow: 2, now: NOW });
    const reviewed = first.items.map((i) => (i.id === 'li:bo-sample' ? recordOutcome(i, 'no_contact_info', NOW) : i));
    const again = importReviewQueue(rows, cols, reviewed, { firstRow: 2, now: NOW + 1 });
    expect(again.kept).toBe(3);
    expect(again.added).toBe(0);
    expect(again.items.find((i) => i.id === 'li:bo-sample')!.status).toBe('reviewed');
    expect(again.remap.size).toBe(0);
  });

  it('holds a new profile link under a known CRM ID and refuses aliases that join two prior contacts', () => {
    const first = importReviewQueue(rows, cols, [], { firstRow: 2, now: NOW });
    for (const link of ['https://linkedin.com/in/another-synthetic-contact', 'https://linkedin.com/in/bo-sample']) {
      const revisited = importReviewQueue([[c('C-1'), c('Other synthetic contact'), c(link)]], cols, first.items, { firstRow: 2, now: NOW });
      expect(revisited.issues).toEqual([{ row: 2, problem: 'identity_conflict' }]);
      expect(revisited.items).toEqual([]);
      expect(revisited.remap.size).toBe(0);
    }
  });

  it('reports a contact whose ID changed (a row that gained a CRM ID) as old ID → new ID, keeping its history (#76, P4)', () => {
    const first = importReviewQueue(rows, cols, [], { firstRow: 2, now: NOW });
    const reviewed = first.items.map((i) => (i.id === 'li:bo-sample' ? recordOutcome(i, 'no_contact_info', NOW) : i));
    const withId = rows.map((r, i) => (i === 1 ? [c('C-9'), ...r.slice(1)] : r));
    const again = importReviewQueue(withId, cols, reviewed, { firstRow: 2, now: NOW + 1 });
    expect([...again.remap]).toEqual([['li:bo-sample', 'crm:c-9']]);
    expect(again.items.find((i) => i.id === 'crm:c-9')).toMatchObject({ status: 'reviewed', crmId: 'C-9' });
    expect(again.kept).toBe(3);
  });
});

describe('review outcomes (#71, #76)', () => {
  const item: ReviewItem = { id: 'li:x', displayName: 'X', rowHint: 2, status: 'pending', attempts: 0, updatedAt: 0 };

  it('maps conclusive outcomes to reviewed / unavailable with a verification date', () => {
    expect(recordOutcome(item, 'contact_info_found', NOW)).toMatchObject({ status: 'reviewed', verifiedOn: '2026-12-01', attempts: 1 });
    expect(recordOutcome(item, 'no_contact_info', NOW).status).toBe('reviewed');
    expect(recordOutcome(item, 'profile_unavailable', NOW).status).toBe('unavailable');
  });

  it.each(['login_wall', 'rate_limited', 'permission_error', 'transient_error'] as const)('%s is never treated as unavailable or reviewed', (o) => {
    const r = recordOutcome(item, o, NOW);
    expect(r.status).toBe('pending');
    expect(r.verifiedOn).toBeUndefined();
    expect(statusText(r)).toMatch(/^Not verified/);
    // An earlier conclusive result is kept, not downgraded.
    expect(recordOutcome(recordOutcome(item, 'contact_info_found', NOW), o, NOW + 1).status).toBe('reviewed');
  });

  it.each(['login_wall', 'rate_limited', 'permission_error', 'transient_error'] as const)(
    'an inconclusive revisit (%s) after a confirmed unavailable profile keeps the red row\'s outcome and status text',
    (o) => {
      const red = recordOutcome(item, 'profile_unavailable', NOW);
      const revisit = recordOutcome(red, o, NOW + 86_400_000);
      expect(revisit).toMatchObject({ status: 'unavailable', outcome: 'profile_unavailable', lastAttemptOutcome: o, verifiedOn: '2026-12-01', attempts: 2 });
      expect(statusText(revisit)).toBe('Profile unavailable (confirmed)');
      // The values written to the sheet keep the confirmed text and the formatting input stays conclusive.
      const s = emptyCrmState();
      s.queue = [revisit];
      const [p] = new CrmService({ store: new CrmStore(memoryArea()), transport: () => { throw new Error('no transport'); }, newId: () => 'x' }).proposals(s);
      expect(p).toMatchObject({ outcome: 'profile_unavailable', values: { reviewStatus: 'Profile unavailable (confirmed)', lastVerified: '2026-12-01' } });
      // The same holds for a reviewed contact.
      const found = recordOutcome(recordOutcome(item, 'no_contact_info', NOW), o, NOW + 1);
      expect(found).toMatchObject({ status: 'reviewed', outcome: 'no_contact_info', lastAttemptOutcome: o });
      expect(statusText(found)).toBe('Reviewed: no contact info available');
    },
  );

  it('only a conclusive result changes the outcome behind the status', () => {
    const red = recordOutcome(recordOutcome(item, 'profile_unavailable', NOW), 'login_wall', NOW + 1);
    const back = recordOutcome(red, 'contact_info_found', NOW + 2);
    expect(back).toMatchObject({ status: 'reviewed', outcome: 'contact_info_found', lastAttemptOutcome: 'contact_info_found' });
    expect(statusText(back)).toBe('Reviewed: contact info recorded');
  });

  it('a red row stored before #76 with an inconclusive outcome still reads as unavailable', () => {
    const legacy: ReviewItem = { ...item, status: 'unavailable', outcome: 'login_wall' };
    expect(statusText(legacy)).toBe('Profile unavailable (confirmed)');
    expect(recordOutcome(legacy, 'rate_limited', NOW).outcome).toBe('profile_unavailable');
  });

  it('skip, reopen and counts', () => {
    const s = skipItem(item, NOW);
    expect(s.status).toBe('skipped');
    expect(statusText(s)).toBe('Skipped');
    expect(reopenItem(s, NOW).status).toBe('pending');
    expect(queueCounts([item, s, recordOutcome(item, 'profile_unavailable', NOW)])).toEqual({ pending: 1, reviewed: 0, unavailable: 1, skipped: 1 });
  });

  it('reopening withdraws the recorded result, also for an item reopened before the result was cleared', () => {
    const reopened = reopenItem(recordOutcome(item, 'profile_unavailable', NOW), NOW + 1);
    expect(reopened).toMatchObject({ status: 'pending', attempts: item.attempts + 1 });
    for (const k of ['outcome', 'lastAttemptOutcome', 'verifiedOn']) expect(reopened).not.toHaveProperty(k);
    expect(statusText(reopened)).toBe('Pending review');
    expect(statusText({ status: 'pending', outcome: 'profile_unavailable' })).toBe('Pending review');
    // An inconclusive visit keeps the contact pending and still says why.
    expect(statusText(recordOutcome(reopened, 'login_wall', NOW + 2))).toBe('Not verified: login wall');
  });

  it('persists the queue locally', async () => {
    const area = memoryArea();
    const store = new CrmStore(area);
    await store.update((s) => {
      s.queue = [item];
    });
    const reopened = new CrmStore(area);
    expect((await reopened.load()).queue).toEqual([item]);
  });
});
