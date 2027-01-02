/**
 * #239: the synthetic form page (tests/fixtures/forms/form-interactions.html) loaded into jsdom, served to the REAL
 * BrowserController through a content port that calls the REAL content-side PageController, and the REAL
 * ExecutionOrchestrator with the production flags. Only the model (a counter that gives up) and the Chrome tab/
 * navigation APIs are fakes. Shared by tests/integration/form-interactions.test.ts and
 * tests/perf/form-interactions.perf.test.ts. Synthetic page and fakes: not a live certification.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { TaskRecord } from '../../src/agent/types';
import { BrowserController } from '../../src/browser/BrowserController';
import type { ContentPort } from '../../src/browser/content-bridge/ContentBridge';
import { PageController } from '../../src/browser/content-side/PageController';
import { ApprovalManager } from '../../src/security/approval/ApprovalManager';
import { MemoryAuditLog } from '../../src/security/audit/AuditLog';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ContentRequestBody, ContentResponseMap, Envelope } from '../../src/shared/types/messages';
import { AgentError, type ActionResult } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type ExecutionMode } from '../../src/shared/types/settings';
import { FakeNavigation, FakeTabs, fakeScreenshots, tab } from '../integration/fakes';
import { Model } from './interactionFixture';

const FIXTURE = join(import.meta.dirname, '../fixtures/forms/form-interactions.html');

/** Loads the fixture's body and runs its behaviour script in the current jsdom document. */
export function loadFormPage(): void {
  const html = readFileSync(FIXTURE, 'utf8');
  const body = /<body>([\s\S]*)<\/body>/.exec(html)![1]!;
  const script = /<script id="behaviour">([\s\S]*?)<\/script>/.exec(body)![1]!;
  document.title = 'Fixture: Form interactions (synthetic)';
  document.body.innerHTML = body.replace(/<script[\s\S]*?<\/script>/g, '');
  new Function(script)();
}

export const submits = () => (window as unknown as { submits: number }).submits;
const byId = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;
export const valueOf = (id: string) => byId(id).value;
export const checkedOf = (id: string) => byId(id).checked;
export const ariaChecked = (id: string) => byId(id).getAttribute('aria-checked');

/** Every form control's id → value/checked state (for byte-for-byte "unchanged" checks). */
export function formState(root: ParentNode = document): Record<string, string> {
  const out: Record<string, string> = {};
  root.querySelectorAll('input, textarea, select, [role=switch]').forEach((el, i) => {
    const key = el.id || `#${i}`;
    if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) out[key] = String(el.checked);
    else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) out[key] = el.value;
    else out[key] = el.getAttribute('aria-checked') ?? '';
  });
  return out;
}

/** The state of every control except the listed ids. */
export function stateExcept(ids: readonly string[]): Record<string, string> {
  const all = formState();
  for (const id of ids) delete all[id];
  return all;
}

export interface Hooks {
  /** Called before each content request reaches the page (e.g. to re-render a node between resolve and perform). */
  before?: (body: ContentRequestBody) => void;
}

/** A ContentPort that hands every request to a real PageController on this document (as the content script does). */
export class DomContent implements ContentPort {
  readonly pc: PageController;
  calls: string[] = [];
  constructor(private readonly hooks: Hooks = {}) {
    this.pc = new PageController(document, { settleQuietMs: 5, settleMaxMs: 60, valueSettleMs: 50 });
  }
  async request<K extends keyof ContentResponseMap>(_tabId: number, body: Extract<ContentRequestBody, { type: K }>): Promise<ContentResponseMap[K]> {
    this.calls.push(body.type === 'perform' ? `perform:${(body as { action: { type: string } }).action.type}` : body.type);
    this.hooks.before?.(body);
    const res = (await this.pc.handle({ channel: 'bia', ...body } as never)) as Envelope<ContentResponseMap[K]>;
    if (!res.ok) throw new AgentError(res.error.code, res.error.message, res.error.retryable, res.error.details);
    return res.data;
  }
}

export interface FormEnvOptions {
  mode?: ExecutionMode;
  /** Answer to every browser-layer approval (default: approve). */
  approve?: boolean | ((summary: string, reasons: string[]) => boolean);
  hooks?: Hooks;
  model?: Model;
  getProvider?: () => Promise<Model>;
  preflight?: () => Promise<void>;
  /** #346: shared page observation, on as in production. */
  pageObservation?: boolean;
  /** The engine's fixed waits take their time (default: they are skipped). */
  realWaits?: boolean;
  /** A repository shared with another orchestrator (a restarted worker). */
  repo?: MemoryTaskRepository;
  /** Wraps every action the orchestrator dispatches (e.g. to never return, as a worker killed mid-action). */
  intercept?: (a: BrowserAction, run: () => Promise<ActionResult>) => Promise<ActionResult>;
}

export function makeFormEnv(o: FormEnvOptions = {}) {
  const url = document.location.href;
  const tabs = new FakeTabs();
  tabs.tabs.set(1, tab({ url, title: document.title }));
  const content = new DomContent(o.hooks);
  const settings = mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: o.mode ?? 'supervised' });
  const approvals = new ApprovalManager();
  const asked: { summary: string; reasons: string[]; actionType: string }[] = [];
  approvals.onChange((e) => {
    if (e.type !== 'requested') return;
    const { summary, reasons, action } = e.approval;
    asked.push({ summary, reasons, actionType: (action as { type: string }).type });
    const yes = typeof o.approve === 'function' ? o.approve(summary, reasons) : (o.approve ?? true);
    queueMicrotask(() => approvals.resolve(e.approval.id, yes));
  });
  const audit = new MemoryAuditLog();
  const controller = new BrowserController({ tabs, navigation: new FakeNavigation(tabs), content, screenshots: fakeScreenshots, approvals, audit, getSettings: async () => settings, emit: () => undefined });
  const model = o.model ?? new Model();
  const performed: string[] = [];
  const orch = new ExecutionOrchestrator({
    repo: o.repo ?? new MemoryTaskRepository(),
    executeAction: async (a, opts) => {
      const exec = () => controller.executeAction(a, { initiator: 'agent', ...opts });
      const r = o.intercept ? await o.intercept(a, exec) : await exec();
      if (a.type !== 'snapshot' && a.type !== 'inspectPage' && a.type !== 'extractText') performed.push(`${a.type}:${r.success ? 'ok' : (r.error?.code ?? 'failed')}`);
      return r;
    },
    getProvider: o.getProvider ?? (async () => model),
    preflight: o.preflight,
    getSettings: async () => settings,
    getTab: async (id) => tabs.get(id).catch(() => undefined),
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async (ms) => (o.realWaits ? new Promise<void>((r) => setTimeout(r, ms)) : undefined),
    // As extension/background/index.ts wires it.
    summaryFromLog: true,
    snapshotDelta: true,
    nativeRoutes: true,
    pageObservation: o.pageObservation ?? true,
    fewerPlanningCalls: true,
  });
  /** Starts the task; approves the plan when asked; returns the task and the time from approval to the end. */
  const run = async (instruction: string, opts: { approvePlan?: boolean } = {}): Promise<{ task: TaskRecord; afterApprovalMs: number; planApproval: boolean }> => {
    let t = await orch.start({ instruction, tabId: 1 });
    await orch.idle(t.id);
    t = await orch.get(t.id);
    let planApproval = false;
    const t0 = performance.now();
    if (t.status === 'awaiting_plan_approval') {
      planApproval = true;
      await orch.approvePlan(t.id, opts.approvePlan ?? true);
      await orch.idle(t.id);
      t = await orch.get(t.id);
    }
    return { task: t, afterApprovalMs: performance.now() - t0, planApproval };
  };
  return { orch, run, controller, tabs, model, asked, audit, content, settings, performed };
}
