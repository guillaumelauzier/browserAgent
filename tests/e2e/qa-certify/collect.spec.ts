import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunSummary } from '../../../src/qa/store/QaReportStore';
import type { FindingView, ReportView } from '../../../src/qa/report/view';
import { expect, test } from '../fixtures';
import { BASE, buildOf } from './deployment.mjs';
import { QA_LOCALES } from './set.mjs';
import { AUDIT_SETTINGS, MEMBER, journeysOf, must, openPortfolio, runCapability, runJourney, signIn, tabOf, watchOutside, type Member } from './portfolio';

/**
 * First half of the certification (#371): the installed build checks five sites and what it says is written down.
 * Nothing here knows which revision has problems, or what they are; the scoring is a program of its own that starts
 * afterwards. `npm run certify:qa`, or `certify:qa:2` for the second set. Takes about ten minutes, so it is not part of the suite.
 */
const OUT = process.env.CERTIFY_QA_OUT;
test.skip(!OUT, 'Opt-in certification: npm run certify:qa.');
test.describe.configure({ mode: 'parallel' });

interface Found extends Pick<FindingView, 'fingerprint' | 'state' | 'rule' | 'component' | 'title' | 'actual' | 'expected' | 'routes'> { severity: string }
const found = (f: FindingView): Found => ({ fingerprint: f.fingerprint, state: f.state, rule: f.rule, component: f.component, title: f.title, actual: f.actual, expected: f.expected, routes: f.routes, severity: f.severity.level });

for (const [device, width] of [['mobile', 390], ['desktop', 1440]] as const) {
  test(`collect on a ${device} window`, async ({ context, panel, send }) => {
    test.setTimeout(40 * 60_000);
    let members: Member[] = [];
    const outside = watchOutside(context, () => members);
    const runs: unknown[] = [];
    const leaks: string[] = [];
    const keys = new Map<string, string>();
    try {
      members = await openPortfolio(send);
      // Tabs that the extension opens itself get the size from here.
      context.on('page', (p) => void p.setViewportSize({ width, height: 800 }).catch(() => undefined));
      const seen = new Set<string>();
      for (const m of members) {
        const { site, origin, requests } = m.deployment;
        const others = members.filter((x) => x !== m);
        const tab = await context.newPage();
        await tab.setViewportSize({ width, height: 800 });
        for (const revision of site.revisions) {
          m.deployment.deploy(revision);
          await m.deployment.reset();
          await context.clearCookies();
          const record = async (check: string, how: Record<string, unknown>, work: () => Promise<{ status: string; ms: number; note?: string | undefined; asked?: string[] }>) => {
            const before = others.map((x) => x.deployment.requests.length);
            const from = requests.length;
            const result = await work().catch((e: Error) => ({ status: 'error', ms: 0, note: e.message }));
            others.forEach((x, i) => x.deployment.requests.length === before[i] || leaks.push(`${x.id} was contacted during ${check} on ${m.id}`));
            // The report of this run, exactly as the owner would export it.
            const reports = (await must<RunSummary[]>(send, { type: 'qaRunsList' })).filter((r) => !seen.has(r.id));
            const findings: Found[] = [];
            for (const r of reports) {
              seen.add(r.id);
              findings.push(...(await must<ReportView>(send, { type: 'qaReportView', runId: r.id, filter: {} })).findings.map(found));
              const { text } = await must<{ text: string }>(send, { type: 'qaReportExport', runId: r.id, filter: {}, format: 'json' });
              for (const x of others) for (const mark of [new URL(x.deployment.origin).host, x.projectId, x.deployment.site.name]) if (text.includes(mark)) leaks.push(`A report of ${m.id} names ${mark} of ${x.id}`);
              for (const [, k] of text.matchAll(/"projectKey": ?"([^"]+)"/g)) {
                if (keys.get(k!) && keys.get(k!) !== m.id) leaks.push(`${m.id} and ${keys.get(k!)} share the project key ${k}`);
                keys.set(k!, m.id);
              }
            }
            const writes = requests.slice(from).filter((r) => r.method !== 'GET' && r.method !== 'HEAD').map((r) => `${r.method} ${r.path}`);
            runs.push({ project: m.id, revision, build: buildOf(revision), device, width, check, ...how, ...result, reports: reports.length, writes, findings });
          };
          const audit = (locale: string, role: 'anonymous' | 'member', pages: string[]) => record('ux_audit', { locale, role }, async () => {
            const v = await runCapability(send, m, await tabOf(panel, tab), 'ux_audit', pages.map((p) => `${origin}${BASE}/${locale}/${p}`), AUDIT_SETTINGS[m.id] ?? {}, role === 'member' ? role : undefined);
            return { status: v.status, ms: v.activeMs, note: v.message };
          });

          await signIn(tab, m, false);
          await record('site_map', { locale: 'en', role: 'anonymous' }, async () => {
            const v = await runCapability(send, m, await tabOf(panel, tab), 'site_map', [`${origin}${BASE}/en/`]);
            return { status: v.status, ms: v.activeMs, note: v.message };
          });
          for (const locale of QA_LOCALES) await audit(locale, 'anonymous', site.pages);
          if (site.role === 'member') {
            await signIn(tab, m, true);
            for (const locale of QA_LOCALES) await audit(locale, 'member', site.pages);
          }
          for (const j of journeysOf(m.id)) {
            if (process.env.CERTIFY_QA_SET === '3') {
              // Each replay journey must see the revision's original state. A
              // preceding language's approved write is not evidence that the
              // next language's baseline is wrong.
              const reset = await m.deployment.reset();
              if (!reset.ok) throw new Error('The holdout could not reset the revision before a journey.');
              await context.clearCookies();
            }
            await signIn(tab, m, j.role === MEMBER);
            await record('journey', { locale: j.id.slice(-2), role: j.role === MEMBER ? 'member' : 'anonymous', journey: j.id }, async () => {
              const from = Date.now();
              const asked: string[] = [];
              const end = await runJourney(send, m, j, asked);
              return { asked, status: end.outcome, ms: Date.now() - from, note: end.report.saved ? end.summary : `${end.summary} ${end.report.reason}` };
            });
          }
        }
        await tab.close();
      }
    } finally {
      for (const m of members) await m.deployment.close();
      mkdirSync(OUT!, { recursive: true });
      const browser = await panel.evaluate(() => navigator.userAgent);
      writeFileSync(join(OUT!, `findings-${device}.json`), JSON.stringify({ schemaVersion: 1, device, width, browser, outside, leaks, runs }, null, 1));
    }
    expect(runs.length).toBeGreaterThan(0);
    // Otherwise the check above compared nothing.
    expect(new Set(keys.values()).size).toBe(members.length);
  });
}
