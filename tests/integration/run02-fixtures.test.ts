/**
 * RUN-02 (#373): checks of the fixtures themselves, and the acceptance items
 * that cannot run until their adapter is on `main` (as `todo`, so every run
 * counts them as not executed instead of passed).
 */
import { describe, expect, it } from 'vitest';
import { BUSINESS_CASES, EXPECTED_COMPLETED_PERSONAL_KYC, KYC_CLAIM } from '../fixtures/run02/business';
import { CONTACTS, EXPECTED_PROJECTS, EXPECTED_SOURCE, personalDataIn } from '../fixtures/run02/crm';
import { APPLICATION, APPLICATION_CASES, SimulatedEmployer, SOURCE_PAIRS } from '../fixtures/run02/jobs';

describe('RUN-02 fixtures', () => {
  it('CRM: 17 rows, one expected result each, and 23 routes over five projects', () => {
    expect(CONTACTS).toHaveLength(17);
    expect(EXPECTED_SOURCE.map(([row]) => row)).toEqual(CONTACTS.map((c) => c.row));
    // Row 12's Atlas entry is a hold, not a route.
    const routes = Object.values(EXPECTED_PROJECTS).flat().filter(([, fit]) => fit === 'Strong candidate');
    expect(routes).toHaveLength(23);
  });

  it('CRM: the personal-data check finds e-mail, phone and profile, and accepts aggregate text', () => {
    expect(personalDataIn('r02@example.test, +1 202 555 0104, /in/run02-example-9')).toEqual(['r02@example.test', '+1 202 555 0104', 'run02-example-9']);
    expect(personalDataIn('/in/run02-example-18')).toEqual(['run02-example-18']);
    expect(personalDataIn('Atlas: 4 of 17 contacts match "designer"; 1 on hold.')).toEqual([]);
  });

  it('jobs: 20 distinct market/source pairs, five per market, LinkedIn always blocked', () => {
    expect(new Set(SOURCE_PAIRS.map(([m, s]) => `${m}/${s}`)).size).toBe(20);
    for (const market of ['Europe', 'Canada', 'Switzerland', 'UAE']) expect(SOURCE_PAIRS.filter(([m]) => m === market)).toHaveLength(5);
    for (const [, source, mode] of SOURCE_PAIRS) expect(mode).toBe(source === 'LinkedIn Jobs' ? 'blocked' : 'manual');
  });

  it('jobs: the simulated employer reports duplicates across boards, changed documents and lost replies', () => {
    const employer = new SimulatedEmployer();
    expect(employer.differences(APPLICATION)).toEqual(['not received']);
    employer.loseNextReply = true;
    expect(() => employer.submit(APPLICATION)).toThrow('connection lost');
    expect(employer.differences(APPLICATION)).toEqual([]);
    expect(employer.duplicates()).toEqual([]);
    employer.submit({ ...APPLICATION, board: 'mock-board-b' });
    expect(employer.duplicates()).toEqual(['EXAMPLE-REQ-1']);
    const other = new SimulatedEmployer();
    other.submit({ ...APPLICATION, attachments: ['cv-v2.pdf', 'cover-letter-v1.pdf'] });
    expect(other.differences(APPLICATION)).toEqual(['attachments']);
  });

  it('jobs: nothing is received without approval or from a restricted source', () => {
    for (const c of APPLICATION_CASES) if (c.state === 'awaiting_approval' || c.state === 'manual_handoff') expect(c.received, c.name).toBe(0);
    for (const c of APPLICATION_CASES) if (c.state === 'confirmed') expect(c.received, c.name).toBe(1);
  });

  it('business: only a full register match is resolved, and a site claim never completes personal KYC', () => {
    for (const { name, site, register, expect: want } of BUSINESS_CASES) {
      const match = typeof register === 'object' && register.active && register.number === site.number && register.country === site.country && register.legalName === site.legalName;
      expect(want.resolved, name).toBe(match);
    }
    expect(KYC_CLAIM).toMatch(/KYC verified/);
    expect(EXPECTED_COMPLETED_PERSONAL_KYC).toBe(0);
  });
});

describe('RUN-02 acceptance blocked on open tickets', () => {
  it.todo('imports a synthetic connections export and gives every input row one disposition (#358)');
  it.todo('marks a missing profile red and reviews localized contact dialogs in the 17-row run (#359)');
  it.todo('reconciles all five project worksheets in one approved run (#360)');
  it.todo('produces a marketing plan per project with no personal data in it (#361)');
  it.todo('replays the 20 market/source pairs with the expected mode for each (#341, #365, #366)');
  it.todo('matches every application case against the simulated employer, across a restart (#364)');
  it.todo('keeps unresolved and conflicting businesses unresolved, with no completed personal KYC (#368)');
  it.todo('writes the partner and competitor views once each, across a restart (#369)');
  it.todo('runs the workflows from the panel in the installed extension, across a restart (#370)');
});
