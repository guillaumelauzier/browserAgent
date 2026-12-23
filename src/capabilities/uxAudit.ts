/**
 * Full UX audit (#370): opens each start page once and runs the read-only page
 * checks: runtime (#352), layout at the current window size (#350) and
 * accessibility (#351). It presses nothing, scrolls nothing and takes no
 * picture. User journeys (#349) and content (#353) need the owner's input and
 * are listed as not covered.
 */
import { runA11yScan, type A11yPagePort } from '../qa/a11y/run';
import type { QaScope } from '../qa/types';
import { runVisualChecks } from '../qa/visual/runVisualChecks';
import type { VisualBrowserPort } from '../qa/visual/types';
import type { ProjectRunRef } from '../projects/types';
import { AgentError } from '../shared/types/results';
import { checkObservations } from './checkResults';
import { keep, openAndWatch, parseSmokeSettings, type SmokeDeps, type SmokeSettings } from './quickSmoke';
import type { Capability } from './types';

export interface AuditDeps extends SmokeDeps {
  /** The project guard for reading a page or one of its frames. Undefined: allowed. */
  mayRead(req: { run: ProjectRunRef; tabId: number; url: string }): Promise<AgentError | undefined>;
  /** The owner's domain policy. */
  domainAllowed(url: string): Promise<boolean>;
  visual(tabId: number, run: ProjectRunRef): VisualBrowserPort;
  a11y: A11yPagePort;
  now?: () => number;
}

const CHECKS_MS = 2_500;
const bare = (url: string) => url.replace(/[?#].*$/, '');

export function uxAudit(d: AuditDeps): Capability<SmokeSettings> {
  const now = d.now ?? Date.now;
  return {
    id: 'ux_audit',
    description: 'Opens each page once and checks loading, layout and accessibility. The findings become a report on the QA page.',
    actions: ['observe', 'navigate'],
    availability: async () => ({ ok: true }),
    parseSettings: parseSmokeSettings,
    itemMs: (s) => s.watchSeconds * 1000 + 2_000 + CHECKS_MS,
    plan: (s) => ({
      steps: [
        'Opens each start page once in the chosen tab. The page you have open there is replaced.',
        `Watches it for ${s.watchSeconds} seconds: server answer, files, images, fonts, videos.`,
        'Measures the layout at the current size of the window: cut or overlapping text, covered controls, sideways scrolling.',
        'Checks accessibility: names, labels, contrast, target sizes, keyboard reach. This covers a part of WCAG 2.2 only.',
        'Follows no links, scrolls nothing, presses nothing, fills in nothing and takes no picture.',
        'Not covered: other window sizes, real key presses, user journeys, wording.',
      ],
      localDrafts: ['Findings, with private data removed', 'A report on the QA page. The last 20 reports are kept, so an older one can be removed'],
      externalWrites: [],
    }),
    report: {
      notCovered: [
        { area: 'device', name: 'Phone and tablet sizes', reason: 'The extension does not resize your window.' },
        { area: 'journey', name: 'User journeys', reason: 'The run panel cannot run journeys yet.' },
      ],
    },
    async runItem(item, settings, context) {
      const { run, tabId, signal } = context;
      const { raw, sample, ctx } = await openAndWatch(d, item, settings, context);
      const opened = bare(await d.tabUrl(tabId));
      // When the run is stopped or paused, both checks end early and the runner drops what this returns.
      let refused: AgentError | undefined;
      const scope: QaScope = {
        async check({ url }) {
          const no = await d.mayRead({ run, tabId, url });
          if (!no) return { ok: true };
          // A frame may be out of bounds; the page itself may not.
          if (bare(url) === bare(await d.tabUrl(tabId))) refused = no;
          return { ok: false, code: String(no.details?.['scopeCode'] ?? no.code), reason: no.message };
        },
      };
      const layout = await runVisualChecks({ runId: context.evidence.runId }, { scope, browser: d.visual(tabId, run), now, signal });
      if (refused) throw refused;
      const access = await runA11yScan({ tabId }, { scope, domainAllowed: d.domainAllowed, page: d.a11y, now, signal });
      if (refused) throw refused;
      // A script may have moved the tab on. It would do so again, so this is not tried again.
      // These results are not about the page that was opened.
      if (bare(await d.tabUrl(tabId)) !== opened) throw new AgentError('INVALID_STATE', 'The page moved to another address while it was checked.');
      const locale = access.environment.locale;
      const facts = { build: sample.build, viewport: sample.viewport };
      const known = locale && /^[a-z]{2,3}(?:-[A-Za-z]{4})?(?:-[A-Z]{2})?$/.test(locale) ? { ...ctx, locale } : ctx;
      return keep([...raw, ...checkObservations([...layout.results, ...access.results], facts, known)]);
    },
  };
}
