/** The five benchmark sites as five projects of one installation (#371). Drives the installed build only through its panel messages. */
import type { BrowserContext, Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CapabilityOverview, CapabilityRunView } from '../../../src/capabilities/types';
import type { ProjectProfile } from '../../../src/projects/types';
import type { JourneyDefinition } from '../../../src/qa/journeys/types';
import type { JourneyEnd, JourneyState } from '../../../src/qa/journeys/JourneyService';
import type { ApprovalRequest, Envelope } from '../../../src/shared/types/messages';
import { BASE, startDeployment } from './deployment.mjs';
import { QA_SITES, SET } from './set.mjs';

export type Deployment = Awaited<ReturnType<typeof startDeployment>>;
export type Send = <T>(msg: Record<string, unknown>) => Promise<Envelope<T>>;
export interface Member { id: string; deployment: Deployment; projectId: string }

export const MEMBER = 'Demo Member';
export const ENVIRONMENT = 'staging';
/** Written by somebody who had seen neither the answer key nor the page sources (docs/QA-CERTIFICATION.md). */
const originalJourneys = JSON.parse(readFileSync(join(import.meta.dirname, SET.journeys), 'utf8')) as JourneyDefinition[];
// Known-defect regression additions, deliberately separate from the frozen original journeys.
const regressions = SET.sites === 'qa-sites-2'
  ? JSON.parse(readFileSync(join(import.meta.dirname, 'journeys-2-regressions.json'), 'utf8')) as JourneyDefinition[]
  : [];
export const JOURNEYS = [...originalJourneys, ...regressions];
export const journeysOf = (site: string) => JOURNEYS.filter((j) => j.id.startsWith(`${site}-`));

/** The settings of the audit on each site, chosen by somebody in the same position, before the run. */
export const AUDIT_SETTINGS = JSON.parse(readFileSync(join(import.meta.dirname, SET.settings), 'utf8')) as Record<string, unknown>;

export async function must<T>(send: Send, msg: Record<string, unknown>): Promise<T> {
  const r = await send<T>(msg);
  if (!r.ok) throw new Error(`${String(msg['type'])}: ${r.error.message}`);
  return r.data;
}
async function until<T>(read: () => Promise<T | undefined>, ms: number, what: string): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 250))) {
    const v = await read();
    if (v !== undefined) return v;
  }
  throw new Error(`Took longer than ${ms} ms: ${what}`);
}

/** Five sites on five addresses, five projects, and the journeys of each. */
export async function openPortfolio(send: Send): Promise<Member[]> {
  await must(send, { type: 'updateSettings', patch: { executionMode: 'autonomous' } });
  const members: Member[] = [];
  for (const { id, role } of QA_SITES) {
    const deployment = await startDeployment(id);
    const { id: projectId } = await must<ProjectProfile>(send, {
      type: 'projectSave', active: true,
      config: {
        name: `Synthetic ${id}`, roles: role === 'member' ? [{ id: 'member', label: MEMBER }] : [], icp: [{ id: 'visitors', version: '1' }], worksheets: [],
        limits: { maxPages: 60, maxActions: 150, maxMinutes: 10, maxModelCalls: 0 },
        environments: [{ id: ENVIRONMENT, label: 'Staging', kind: 'staging', sites: [{ origin: deployment.origin }], excludedPaths: [], allow: ['observe', 'navigate', 'interact', 'mutate'] }],
      },
    });
    for (const j of journeysOf(id)) {
      const saved = await must<{ ok: boolean; problems?: unknown }>(send, { type: 'qaJourneySave', projectId, json: JSON.stringify(j) });
      if (!saved.ok) throw new Error(`${j.id}: ${JSON.stringify(saved.problems)}`);
    }
    members.push({ id, deployment, projectId });
  }
  return members;
}

export const tabOf = (panel: Page, page: Page) => panel.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)!.id!, page.url());

/** Every step of a person: the tab shows the site, signed in or not. */
export async function signIn(page: Page, m: Member, member: boolean) {
  await page.goto(`${m.deployment.origin}${BASE}/en/`);
  const button = page.locator(`header button[value=${member ? 'member' : 'anonymous'}]`);
  if (await button.count()) await Promise.all([page.waitForURL(`${m.deployment.origin}${BASE}/en/`), button.click()]);
}

export async function runCapability(send: Send, m: Member, tabId: number, capability: string, startUrls: string[], settings: unknown = {}, roleId?: string): Promise<CapabilityRunView> {
  const { preview: { plan } } = await must<{ preview: { plan: { id: string; digest: string } } }>(send, { type: 'capabilityReview', capability, projectId: m.projectId, environmentId: ENVIRONMENT, startUrls, settings, ...(roleId && { roleId }) });
  await must(send, { type: 'capabilityStart', planId: plan.id, digest: plan.digest, tabId });
  return until(async () => {
    const v = (await must<CapabilityOverview>(send, { type: 'capabilityOverview' })).runs.find((r) => r.planId === plan.id);
    // The report is written last.
    return v && (v.status === 'finished' ? v.report : !['running', 'waiting'].includes(v.status)) ? v : undefined;
  }, 240_000, `${capability} on ${m.id}`);
}

/** What the browser asks the owner before it acts. The owner says yes on the site under test and nowhere else. */
export async function answerAsOwner(send: Send, m: Member, asked: string[] = []): Promise<void> {
  for (const a of await must<ApprovalRequest[]>(send, { type: 'getPendingApprovals' })) {
    const approved = a.origin === m.deployment.origin;
    const r = await send<boolean>({ type: 'resolveApproval', id: a.id, approved });
    if (r.ok && r.data) asked.push(`${approved ? 'approved' : 'refused'}: ${a.summary} (${a.reasons.join(' ')})`);
  }
}

export async function runJourney(send: Send, m: Member, j: JourneyDefinition, asked: string[] = []): Promise<JourneyEnd> {
  const input = { key: `${m.projectId}:${j.id}:${j.version}`, environmentId: ENVIRONMENT, baseUrl: m.deployment.origin };
  const { preview: { plan } } = await must<{ preview: { plan: { id: string; digest: string } } }>(send, { type: 'qaJourneyReview', input });
  await must(send, { type: 'qaJourneyStart', planId: plan.id, digest: plan.digest, confirmChanges: true });
  return until(async () => {
    await answerAsOwner(send, m, asked);
    const s = await must<JourneyState>(send, { type: 'qaJourneyState' });
    return s.running ? undefined : s.last;
  }, 120_000, j.id);
}

/** Addresses outside the five sites and the extension that any page asked for. */
export function watchOutside(context: BrowserContext, members: () => Member[], known: string[] = []): string[] {
  const outside: string[] = [];
  context.on('request', (r) => {
    const { protocol, origin } = new URL(r.url());
    if (protocol.startsWith('http') && !members().some((m) => m.deployment.origin === origin) && !known.some((k) => r.url().startsWith(k))) outside.push(r.url());
  });
  return outside;
}
