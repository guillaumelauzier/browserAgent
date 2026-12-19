import { beforeEach, describe, expect, it } from 'vitest';
import { ACTION_TOOLS, parseDecision } from '../../src/agent/tools/browserTools';
import { SECURITY_RULES } from '../../src/agent/prompts';
import { BrowserController } from '../../src/browser/BrowserController';
import { ApprovalManager } from '../../src/security/approval/ApprovalManager';
import { MemoryAuditLog } from '../../src/security/audit/AuditLog';
import { MANUAL_ONLY_DOMAINS, classifyAction, isManualOnlyDomain, manualOnlyNavigationRefusal } from '../../src/security/policy/SecurityPolicy';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { TabInfo } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, type Settings } from '../../src/shared/types/settings';
import { MemoryWorkflowDefinitionRepository } from '../../src/workflows/WorkflowDefinitionRepository';
import { MemoryWorkflowRunRepository } from '../../src/workflows/WorkflowRunRepository';
import { WorkflowRunner, type WorkflowTaskPort } from '../../src/workflows/WorkflowRunner';
import type { WorkflowDefinition } from '../../src/workflows/types';
import { FakeContent, FakeNavigation, FakeTabs, fakeScreenshots } from './fakes';

/**
 * LinkedIn is manual-only everywhere (owner decision 2026-12-19, #76/#70).
 * The agent's navigate/open_tab tools, workflow navigate steps and any other
 * caller of the browser layer may not open a LinkedIn address, and a page
 * load that ends on LinkedIn (a redirect, e.g. through lnkd.in) stops there
 * without reading the page.
 *
 * Synthetic addresses only; fake tabs and navigation APIs that record every
 * call. Nothing is opened or fetched. This is mock evidence, not a live test.
 */

const LINKEDIN_URLS = [
  'https://www.linkedin.com/in/synthetic-example',
  'https://linkedin.com/in/synthetic-example',
  'http://fr.linkedin.com/in/synthetic-example',
  'https://WWW.LinkedIn.com/company/example-0000',
  'www.linkedin.com/in/synthetic-example',
  'linkedin.com/in/synthetic-example',
  'https://lnkd.in/example0000',
  'lnkd.in/example0000',
  'https://www.linkedin.com./in/synthetic-example',
];
const ALLOWED_URLS = ['https://shop.example.test/orders', 'https://linkedin.com.example.test/in/x', 'https://notlinkedin.com.example.test/', 'https://example.test/?ref=linkedin.com'];

/** Fakes that record every tabs/navigation call by name. */
class CountingTabs extends FakeTabs {
  calls: string[] = [];
  constructor() {
    super();
    for (const m of ['get', 'getActive', 'list', 'open', 'close', 'activate', 'getWorkingTabId', 'setWorkingTab'] as const) {
      const orig = (this as unknown as Record<string, (...a: unknown[]) => unknown>)[m]!.bind(this);
      (this as unknown as Record<string, unknown>)[m] = (...a: unknown[]) => {
        this.calls.push(`tabs.${m}`);
        return orig(...a);
      };
    }
  }
}

class RedirectingNavigation extends FakeNavigation {
  calls: string[] = [];
  /** Where a URL really lands (a redirect), by requested URL. */
  redirects = new Map<string, string>();
  constructor(private readonly t: CountingTabs) {
    super(t);
  }
  override async navigate(id: number, url: string) {
    this.calls.push(`navigation.navigate ${url}`);
    const r = await super.navigate(id, url);
    const to = this.redirects.get(url);
    if (to) this.t.tabs.get(id)!.url = to;
    return to ? { ...r, url: to, title: 'Synthetic page title that must not be returned' } : r;
  }
  override async waitForLoad(id: number) {
    this.calls.push('navigation.waitForLoad');
    const t = this.t.tabs.get(id)!;
    const to = this.redirects.get(t.url);
    if (to) t.url = to;
    t.status = 'complete';
    t.title = 'Synthetic page title that must not be returned';
    return { ...t };
  }
  override async back(id: number) {
    this.calls.push('navigation.back');
    const to = this.redirects.get('back');
    if (to) this.t.tabs.get(id)!.url = to;
    return this.t.get(id);
  }
}

let tabs: CountingTabs;
let navigation: RedirectingNavigation;
let content: FakeContent;
let settings: Settings;
let controller: BrowserController;
let audit: MemoryAuditLog;

beforeEach(() => {
  tabs = new CountingTabs();
  navigation = new RedirectingNavigation(tabs);
  content = new FakeContent({ extractText: () => ({ text: 'must never be read', truncated: false }) });
  settings = structuredClone(DEFAULT_SETTINGS);
  settings.executionMode = 'autonomous';
  audit = new MemoryAuditLog();
  controller = new BrowserController({ tabs, navigation, content, screenshots: fakeScreenshots, approvals: new ApprovalManager(), audit, getSettings: async () => settings });
});

describe('policy: manual-only navigation (pure)', () => {
  it('lists LinkedIn and its lnkd.in shortener as manual-only', () => {
    expect(MANUAL_ONLY_DOMAINS).toEqual(expect.arrayContaining(['linkedin.com', 'lnkd.in']));
  });

  it('refuses navigate and openTab to LinkedIn for every initiator, with the link for the owner', () => {
    for (const url of ['https://www.linkedin.com/in/synthetic-example', 'https://lnkd.in/example0000', 'https://de.linkedin.com/in/x']) {
      for (const initiator of ['agent', 'workflow', 'user'] as const) {
        for (const action of [{ type: 'navigate', url }, { type: 'openTab', url }] as BrowserAction[]) {
          const d = classifyAction(action, { url, initiator, mode: 'autonomous', domainPolicy: DEFAULT_SETTINGS.domainPolicy });
          expect(d.level, `${action.type} ${url} ${initiator}`).toBe('blocked');
          expect(d.reasons.join(' ')).toContain(`Open this page yourself: ${url}`);
        }
      }
    }
  });

  it('does not block look-alike or unrelated hosts', () => {
    for (const url of ALLOWED_URLS) {
      expect(isManualOnlyDomain(url), url).toBe(false);
      expect(manualOnlyNavigationRefusal(url), url).toBeUndefined();
      expect(classifyAction({ type: 'navigate', url }, { url, initiator: 'agent', mode: 'autonomous', domainPolicy: DEFAULT_SETTINGS.domainPolicy }).level, url).toBe('low');
    }
  });

  it('drops embedded credentials from the link it hands back', () => {
    const msg = manualOnlyNavigationRefusal('https://someone:example-secret@www.linkedin.com/in/x')!;
    expect(msg).not.toContain('example-secret');
    expect(msg).toContain('Open this page yourself: https://www.linkedin.com/in/x');
  });
});

describe('BrowserController: LinkedIn is never opened', () => {
  it.each(LINKEDIN_URLS)('navigate and openTab to %s are refused with zero tab and page calls', async (url) => {
    for (const initiator of ['agent', 'workflow', 'user'] as const) {
      for (const action of [{ type: 'navigate', url }, { type: 'navigate', url, tabId: 1 }, { type: 'openTab', url }, { type: 'openTab', url, active: false }] as BrowserAction[]) {
        const r = await controller.executeAction(action, { initiator });
        expect(r.success, `${action.type} ${url}`).toBe(false);
        expect(r.error).toMatchObject({ code: 'POLICY_BLOCKED', retryable: false, details: { manualOnly: true } });
        expect(r.error!.message).toMatch(/manual-only \(LinkedIn\).*Open this page yourself: https?:\/\//);
      }
    }
    expect(tabs.calls).toEqual([]);
    expect(navigation.calls).toEqual([]);
    expect(content.calls).toEqual([]);
    expect(tabs.tabs.size).toBe(1);
    expect(tabs.tabs.get(1)!.url).not.toMatch(/linkedin|lnkd/i);
    expect(audit.entries.every((e) => e.outcome === 'blocked' && e.risk === 'blocked')).toBe(true);
  });

  it.each(ALLOWED_URLS)('non-LinkedIn %s still opens normally', async (url) => {
    const r = await controller.executeAction({ type: 'navigate', url }, { initiator: 'agent' });
    expect(r.success).toBe(true);
    expect(navigation.calls).toEqual([`navigation.navigate ${url}`]);
    const o = await controller.executeAction({ type: 'openTab', url }, { initiator: 'agent' });
    expect(o.success).toBe(true);
    expect(tabs.calls).toContain('tabs.open');
  });

  it('a navigation that redirects to LinkedIn stops, returns nothing of the page, and the tab is not read afterwards', async () => {
    navigation.redirects.set('https://short.example.test/abc', 'https://www.linkedin.com/in/synthetic-example');
    const r = await controller.executeAction({ type: 'navigate', url: 'https://short.example.test/abc' }, { initiator: 'agent' });
    expect(r).toMatchObject({ success: false, error: { code: 'POLICY_BLOCKED', retryable: false, details: { manualOnly: true } } });
    expect(r.error!.message).toContain('Open this page yourself: https://www.linkedin.com/in/synthetic-example');
    expect(r.result).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain('Synthetic page title');
    expect(content.calls).toEqual([]);
    expect(audit.entries.at(-1)).toMatchObject({ outcome: 'blocked', risk: 'blocked' });

    // Every later read or interaction on that tab is refused before the page is touched.
    for (const action of [{ type: 'snapshot' }, { type: 'extractText' }, { type: 'inspectPage' }, { type: 'screenshot' }, { type: 'click', target: { ref: 'e1' } }, { type: 'pressKey', key: 'Enter' }] as BrowserAction[]) {
      const after = await controller.executeAction(action, { initiator: 'agent' });
      expect(after.error?.code, action.type).toBe('POLICY_BLOCKED');
    }
    expect(content.calls).toEqual([]);
  });

  it('an opened tab that lands on LinkedIn (lnkd.in redirect) is reported and its id is not returned', async () => {
    navigation.redirects.set('https://links.example.test/go', 'https://www.linkedin.com/in/synthetic-example');
    const r = await controller.executeAction({ type: 'openTab', url: 'https://links.example.test/go' }, { initiator: 'agent' });
    expect(r).toMatchObject({ success: false, error: { code: 'POLICY_BLOCKED', details: { manualOnly: true } } });
    // Without the tab id the agent cannot take ownership of it (recordTabResult needs it).
    expect(r.result).toBeUndefined();
    expect(content.calls).toEqual([]);
  });

  it('going back onto a LinkedIn page stops too', async () => {
    navigation.redirects.set('back', 'https://lnkd.in/example0000');
    const r = await controller.executeAction({ type: 'back' }, { initiator: 'agent' });
    expect(r.error).toMatchObject({ code: 'POLICY_BLOCKED', details: { manualOnly: true } });
  });

  it('a redirect to a look-alike host is not treated as LinkedIn', async () => {
    navigation.redirects.set('https://short.example.test/abc', 'https://linkedin.com.example.test/in/x');
    const r = await controller.executeAction({ type: 'navigate', url: 'https://short.example.test/abc' }, { initiator: 'agent' });
    expect(r.success).toBe(true);
  });
});

describe('agent tools: navigate / open_tab to LinkedIn', () => {
  it.each(LINKEDIN_URLS)('the tool call for %s reaches the policy and is refused with zero tab calls', async (url) => {
    for (const name of ['navigate', 'open_tab']) {
      const decision = parseDecision({ id: 'c1', name, arguments: JSON.stringify({ url, reason: 'synthetic' }) }, ACTION_TOOLS);
      expect(decision.kind).toBe('action');
      const r = await controller.executeAction((decision as { action: BrowserAction }).action, { initiator: 'agent' });
      expect(r.error).toMatchObject({ code: 'POLICY_BLOCKED', retryable: false });
    }
    expect(tabs.calls).toEqual([]);
    expect(navigation.calls).toEqual([]);
  });

  it('tells the model to hand LinkedIn links to the user instead of opening them', () => {
    expect(SECURITY_RULES).toMatch(/LinkedIn \(linkedin\.com, lnkd\.in\) is manual-only: never navigate to it, open it in a tab/);
    expect(SECURITY_RULES).toMatch(/give the user the link/);
    expect(SECURITY_RULES).not.toMatch(/open the page and ask the user/);
    for (const name of ['navigate', 'open_tab']) {
      expect(ACTION_TOOLS.find((t) => t.name === name)!.description).toMatch(/Never a LinkedIn \(manual-only\) address: give the user that link instead/);
    }
  });
});

describe('workflow navigate steps to LinkedIn', () => {
  const tasks = { startPrepared: async () => { throw new Error('no agent steps here'); }, get: async () => { throw new Error('none'); }, pause: async () => { throw new Error('none'); }, resume: async () => { throw new Error('none'); }, stop: async () => { throw new Error('none'); }, busy: () => false, onUpdate: () => () => undefined } as unknown as WorkflowTaskPort;

  async function run(url: string, type: 'navigate' | 'openTab') {
    const def: WorkflowDefinition = {
      id: 'wf-li',
      name: 'Synthetic flow',
      description: '',
      version: 1,
      parameters: [{ name: 'site', type: 'url', required: true }],
      steps: [
        { id: 'open', type: 'action', action: { type, url: '{{site}}' }, idempotent: true, retry: { maxAttempts: 3, backoffMs: 1, retryOn: ['TIMEOUT', 'NAVIGATION_FAILED'] } },
        { id: 'read', type: 'action', action: { type: 'extractText' }, idempotent: true },
      ],
      completionCriteria: [],
    };
    const definitions = new MemoryWorkflowDefinitionRepository();
    await definitions.publish(def);
    const runner = new WorkflowRunner({
      definitions,
      runs: new MemoryWorkflowRunRepository(),
      tasks,
      executeAction: (a, o) => controller.executeAction(a, { initiator: 'workflow', ...(o?.domainProfiles && { domainProfiles: o.domainProfiles }) }),
      getSettings: async () => settings,
      getTab: async (id) => ({ id, url: 'https://shop.example.test/', title: 't', active: true, windowId: 1 }) as TabInfo,
      emit: () => undefined,
      sleep: async () => undefined,
    });
    const started = await runner.start({ workflowId: def.id, inputs: { site: url }, tabId: 1 });
    await runner.idle(started.id);
    return (await runner.get(started.id)).run;
  }

  it.each(['https://www.linkedin.com/in/synthetic-example', 'https://lnkd.in/example0000', 'https://fr.linkedin.com/in/synthetic-example'])('a navigate or openTab step to %s pauses the run with the link; no tab call, no page read', async (url) => {
    for (const type of ['navigate', 'openTab'] as const) {
      const r = await run(url, type);
      expect(r.status).toBe('paused');
      expect(JSON.stringify(r.log)).toContain(`Open this page yourself: ${url}`);
    }
    // One refusal per step: a policy refusal is not in the step's retry rule.
    expect(audit.entries.filter((e) => e.outcome === 'blocked')).toHaveLength(2);
    expect(tabs.calls).toEqual([]);
    expect(navigation.calls).toEqual([]);
    expect(content.calls).toEqual([]);
  });

  it('a navigate step to a non-LinkedIn site still runs', async () => {
    content.handlers.extractText = () => ({ text: 'synthetic', truncated: false });
    const r = await run('https://shop.example.test/orders', 'navigate');
    expect(r.status).toBe('completed');
    expect(navigation.calls).toEqual(['navigation.navigate https://shop.example.test/orders']);
  });
});
