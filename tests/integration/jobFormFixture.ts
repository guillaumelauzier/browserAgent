/** The synthetic application form behind the REAL BrowserController, policy and content-side PageController. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserController } from '../../src/browser/BrowserController';
import { browserForm } from '../../src/jobsearch/application/browserForm';
import type { ApplicationTarget, ApprovedDocument, ApprovedFact } from '../../src/jobsearch/application/draft';
import { ApprovalManager } from '../../src/security/approval/ApprovalManager';
import { MemoryAuditLog } from '../../src/security/audit/AuditLog';
import type { TimelineEntry } from '../../src/shared/types/messages';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';
import { DomContent, type Hooks } from '../agent/formFixture';
import { FakeNavigation, FakeTabs, fakeScreenshots, tab } from './fakes';

const FIXTURE = join(import.meta.dirname, '../fixtures/jobs/application-form.html');

export function loadApplication(): void {
  const body = /<body>([\s\S]*)<\/body>/.exec(readFileSync(FIXTURE, 'utf8'))![1]!;
  const script = /<script id="behaviour">([\s\S]*?)<\/script>/.exec(body)![1]!;
  document.title = 'Apply: Data Engineer | Example Robotics';
  document.body.innerHTML = body.replace(/<script[\s\S]*?<\/script>/g, '');
  new Function(script)();
}

export const el = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;
export const sends = () => (window as unknown as { sends: string[] }).sends;

export function makePort(hooks: Hooks = {}, confidential?: boolean) {
  const tabs = new FakeTabs();
  tabs.tabs.set(1, tab({ url: document.location.href, title: document.title }));
  const approvals = new ApprovalManager();
  const asked: string[] = [];
  approvals.onChange((e) => {
    if (e.type !== 'requested') return;
    asked.push(e.approval.summary);
    queueMicrotask(() => approvals.resolve(e.approval.id, true));
  });
  const performed: string[] = [];
  const audit = new MemoryAuditLog();
  const timeline: TimelineEntry[] = [];
  const controller = new BrowserController({ tabs, navigation: new FakeNavigation(tabs), content: new DomContent(hooks), screenshots: fakeScreenshots, approvals, audit, getSettings: async () => DEFAULT_SETTINGS, emit: (e) => void timeline.push(e) });
  const port = browserForm(async (a) => {
    if (a.type !== 'snapshot' && a.type !== 'inspectPage') performed.push(a.type);
    const applicationReview = (a.type === 'snapshot' && a.applicationForms) || (a.type === 'click' && a.expectedApplication);
    return controller.executeAction(a, { initiator: applicationReview ? 'user' : 'agent', ...((applicationReview || confidential) && { confidential: true }) });
  }, 1);
  return { port, performed, asked, audit, timeline };
}

export const target = (over: Partial<ApplicationTarget> = {}): ApplicationTarget => ({
  employer: 'Example Robotics GmbH', title: 'Data Engineer', requisitionId: 'REQ-12', origins: [document.location.origin], applicantEmail: 'ada@example.test', mode: 'assisted', ...over,
});

const answers: [ApprovedFact['key'], string, string[]?][] = [
  ['first_name', 'Ada'], ['last_name', 'Sample'], ['email', 'ada@example.test'], ['phone', '+41 44 555 01 00'], ['street', 'Teststrasse 1'], ['postal_code', '8000'], ['city', 'Zurich'],
  ['region', 'ZH'], ['country', 'Schweiz', ['Switzerland']], ['linkedin', 'https://example.test/in/ada'], ['github', 'https://example.test/ada'], ['website', 'https://ada.example.test'], ['current_employer', 'Sample Labs'],
  ['current_title', 'Engineer'], ['years_experience', '6'], ['highest_degree', 'Master'], ['university', 'Example University'], ['notice_period', '3 months'], ['referral_source', 'Job board'],
];
export const facts = (): ApprovedFact[] => [
  ...answers.map(([key, value, aliases]) => ({ id: `f-${key}`, key: key!, value, ...(aliases && { aliases }), source: 'CV, version 3', approved: true })),
  { id: 'f-why', questions: ['Why do you want this job?'], value: 'I like robots.', source: 'Answer you wrote', approved: true },
];
export const documents = (): ApprovedDocument[] => [{ id: 'd-cv', kind: 'cv', name: 'ada-cv.pdf', version: '3', sha256: 'a'.repeat(64), approved: true }];
