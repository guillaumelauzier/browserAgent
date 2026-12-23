/** Run goals read without a model (#370). Synthetic goals only. */
import { describe, expect, it } from 'vitest';
import { parseGoal } from '../../src/capabilities/goal';

describe('parseGoal', () => {
  it('reads the example of the issue and says what it will not do', () => {
    const g = parseGoal('Audit this site on mobile for first-time buyers and draft issues');
    expect(g).toMatchObject({ capability: 'ux_audit', audience: 'first-time buyers', urls: [] });
    expect(g.notes.join(' ')).toMatch(/sizes cannot be set/);
    expect(g.notes.join(' ')).toMatch(/Draft them from its report/);
    expect(parseGoal('Quick check and draft issues').notes.join(' ')).toMatch(/Issues are not drafted or posted/);
  });
  it.each([
    ['Quick check of this site', 'quick_smoke'],
    ['Run a smoke test', 'quick_smoke'],
    ['Retest the audit findings', 'retest'],
    ['Review my CRM contacts', 'crm_review'],
    ['Shortlist jobs and draft a cover letter', 'job_shortlist'],
    ['Find competitors and partners', 'business_research'],
  ])('%s', (text, kind) => expect(parseGoal(text).capability).toBe(kind));

  it('takes addresses without the punctuation after them, once each, and ignores the words in them', () => {
    const g = parseGoal('Quick check of https://shop.example.test/audit, and https://shop.example.test/audit.');
    expect(g.urls).toEqual(['https://shop.example.test/audit']);
    expect(g.capability).toBe('quick_smoke');
  });
  it('does not guess', () => {
    const g = parseGoal('Bonjour');
    expect(g.capability).toBeUndefined();
    expect(g.notes[0]).toMatch(/Choose one/);
  });
  it('says that nothing is sent and where exclusions come from', () => {
    expect(parseGoal('Quick check except /admin and email the result').notes).toEqual([expect.stringMatching(/Excluded pages come from the project/), expect.stringMatching(/does not send/)]);
  });
});
