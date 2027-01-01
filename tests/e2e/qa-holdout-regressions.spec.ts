import type { BrowserContext } from '@playwright/test';
import type { ProjectProfile } from '../../src/projects/types';
import type { JourneyCheck, JourneyDefinition, JourneyStep } from '../../src/qa/journeys/types';
import type { ReportView } from '../../src/qa/report/view';
import { expect, test } from './fixtures';
import { startDeployment } from './qa-certify/deployment.mjs';
import { ENVIRONMENT, MEMBER, must, runJourney, signIn, type Send } from './qa-certify/portfolio';
import { QA_SITES } from './qa-sites-3/catalog.mjs';
import { startQaSites } from './qa-sites-3/server.mjs';

// Known-defect regression cases. These never enter the frozen collector or its score.
const suite = { sites: QA_SITES, startSites: startQaSites };
const url = (page: string, locale = 'en') => `{{baseUrl}}/app/${locale}/${page}`;
const text = (contains: string): JourneyCheck => ({ kind: 'text', contains });
const read = (id: string, page: string, check: JourneyCheck, locale?: string): JourneyStep => ({
  id, action: { type: 'navigate', url: url(page, locale) }, effect: 'view', expect: [check],
});
const choose = (id: string, name: string): JourneyStep => ({
  id, action: { type: 'check', target: { role: 'radio', name, exact: true }, checked: true }, effect: 'view',
  expect: [{ kind: 'element', target: { role: 'radio', name }, checked: true }],
});
const pickupSelection: JourneyCheck = {
  kind: 'element', target: { role: 'combobox', name: 'Collection point' }, value: 'greenhouse',
};
const submit = (id: string, name: string, acknowledgement: string): JourneyStep => ({
  id, action: { type: 'click', target: { role: 'button', name, exact: true } }, effect: 'mutates', expect: [text(acknowledgement)],
});

async function checkPair(context: BrowserContext, send: Send, site: string, journey: JourneyDefinition, revisions: { control: string; seeded: string }, writes: string[], rule: string) {
  const deployment = await startDeployment(site, 0, suite);
  const page = await context.newPage();
  await page.setViewportSize({ width: 390, height: 800 });
  const others: string[] = [];
  context.on('request', (request) => {
    const u = new URL(request.url());
    if (/^https?:$/.test(u.protocol) && u.origin !== deployment.origin) others.push(u.origin);
  });
  context.on('page', (tab) => void tab.setViewportSize({ width: 390, height: 800 }).catch(() => undefined));
  try {
    await must(send, { type: 'updateSettings', patch: { executionMode: 'autonomous' } });
    const { id: projectId } = await must<ProjectProfile>(send, { type: 'projectSave', active: true, config: {
      name: `Synthetic known check ${site}`, roles: journey.role ? [{ id: 'member', label: MEMBER }] : [], worksheets: [],
      icp: [{ id: 'visitors', version: '1' }], limits: { maxPages: 40, maxActions: 100, maxMinutes: 5, maxModelCalls: 0 },
      environments: [{ id: ENVIRONMENT, label: 'Staging', kind: 'staging', sites: [{ origin: deployment.origin }], excludedPaths: [], allow: ['observe', 'navigate', 'interact', 'mutate'] }],
    } });
    const member = { id: site, projectId, deployment };
    await expect(must<{ ok: boolean }>(send, { type: 'qaJourneySave', projectId, json: JSON.stringify(journey) })).resolves.toMatchObject({ ok: true });
    for (const [kind, revision] of Object.entries(revisions)) {
      deployment.deploy(revision);
      expect((await deployment.reset()).ok).toBe(true);
      await context.clearCookies();
      await signIn(page, member, !!journey.role);
      const from = deployment.requests.length;
      const end = await runJourney(send, member, journey);
      expect(end.outcome, `${site} ${kind}: ${end.summary}`).toBe(kind === 'control' ? 'pass' : 'fail');
      expect(end.report.saved).toBe(true);
      if (!end.report.saved) throw new Error('The known regression journey did not store its report.');
      const report = await must<ReportView>(send, { type: 'qaReportView', runId: end.report.runId, filter: {} });
      const firm = report.findings.filter((f) => f.state === 'confirmed' || f.state === 'intermittent');
      if (kind === 'seeded') expect(firm.map((f) => f.rule)).toContain(rule);
      else expect(firm).toEqual([]);
      expect(deployment.requests.slice(from).filter((r) => r.method === 'POST').map((r) => r.path)).toEqual(writes);
    }
    expect(others).toEqual([]);
  } finally {
    await page.close();
    await deployment.close();
  }
}

test('known holdout: a success message cannot stand in for a saved Cedar room reservation', async ({ context, send }) => {
  test.setTimeout(180_000);
  await checkPair(context, send, 'cedar-library', {
    schemaVersion: 1, id: 'known-cedar-persistence', name: 'Cedar room persistence', version: 1, budgetMs: 45_000, start: url('rooms'),
    steps: [
      choose('choose-room', 'Maple Room Four seats · group study'),
      // The unnamed combobox is a separate seeded defect. This persistence
      // probe names it by a reviewed selector and keeps the separate name audit.
      { id: 'choose-time', action: { type: 'select', target: { selector: '#room-time' }, value: '14:00' }, effect: 'view' },
      submit('reserve', 'Reserve room', 'Room reserved. Confirmation CDR-206.'),
    ],
    goal: { description: 'Read the persisted room and time.', checks: [text('Room reserved. Confirmation CDR-206.')], readBack: { via: { url: url('reservation') }, checks: [text('CDR-206'), text('Maple Room'), text('14:00')] } },
  }, { control: 'p4w7', seeded: 'n8f2' }, ['/app/en/book-room'], 'read-back');
});

test('known holdout: the Meadow collection point remains after changing a different field', async ({ context, send }) => {
  test.setTimeout(180_000);
  await checkPair(context, send, 'meadow-market', {
    schemaVersion: 1, id: 'known-meadow-cross-field-persistence', name: 'Meadow collection point persistence', version: 1, budgetMs: 55_000, role: MEMBER, start: url('box'),
    preconditions: [text('Member session')],
    steps: [
      choose('choose-small', 'Small Harvest Box For 1–2 people'),
      submit('reserve-small', 'Reserve box', 'Your box is reserved.'),
      read('pickup', 'pickup', text('Small Harvest Box')),
      { id: 'pick-greenhouse', action: { type: 'select', target: { role: 'combobox', name: 'Collection point', exact: true }, value: 'greenhouse' }, effect: 'view', expect: [pickupSelection] },
      submit('save-location', 'Save collection point', 'Collection point saved.'),
      { id: 'verify-first-save', action: { type: 'reload' }, effect: 'view', expect: [pickupSelection] },
      read('boxes', 'box', text('Produce boxes')),
      choose('choose-family', 'Family Harvest Box For 3–4 people'),
      submit('reserve-family', 'Reserve box', 'Your box is reserved.'),
    ],
    goal: { description: 'The changed box keeps the previously saved pickup point.', checks: [text('Your box is reserved.')], readBack: { via: { url: url('pickup') }, checks: [text('Family Harvest Box'), pickupSelection] } },
  }, { control: 'm2x8', seeded: 'v7t4' }, ['/app/en/reserve-box', '/app/en/update-pickup', '/app/en/reserve-box'], 'read-back');
});

test('known holdout: the repair ticket status must agree with the French intake statement', async ({ context, send }) => {
  test.setTimeout(120_000);
  await checkPair(context, send, 'lumen-repairs', {
    schemaVersion: 1, id: 'known-lumen-ticket-status', name: 'Lumen repair status in French', version: 1, budgetMs: 45_000, start: url('estimate', 'fr'),
    steps: [read('ticket', 'tickets', text('Dossier LR-104'), 'fr')],
    goal: { description: 'The desk lamp repair is received, as the intake statement says.', checks: [text('L’équipe a reçu cette demande.'), text('Reçu'), { kind: 'text', contains: 'Annulé', absent: true }] },
  }, { control: 'q3b6', seeded: 'g8s4' }, [], 'goal');
});
