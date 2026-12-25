/**
 * Project profiles, reviewed run plans and the guard for work inside a run (#344).
 *
 * Runs in the background only. A caller names a plan and the digest it was
 * approved with; the project, the environment, the tab's address and the
 * current configuration are always looked up here, so nothing the panel (or a
 * model) sends can widen a run. Every check and its counter update happen one
 * at a time, and the counter is saved before the action it is for.
 */
import type { ActionScopePort, ActionScopeStep } from '../browser/BrowserController';
import type { TabsPort } from '../browser/tabs/TabManager';
import type { BrowserAction } from '../shared/types/actions';
import { AgentError, type ErrorCode } from '../shared/types/results';
import { newId } from '../shared/util/id';
import { scrubSecrets } from '../security/credentials';
import { canonicalJson } from '../workflows/schema';
import { accountState, markOf, type AccountReader, type AccountState } from './account';
import type { ProjectRepository } from './ProjectRepository';
import { countAction, planRefusal, resultsKey, runDigest } from './runPlan';
import { checkAccount, decideScope, refuse, resolvePage, resolveRepository, type ScopeDecision } from './scope';
import { PROJECT_SCHEMA_VERSION, SCOPE_ACTIONS, type ModelFacts, type ProjectConfig, type ProjectProblem, type ProjectProfile, type ProjectRunRef, type RunChoice, type RunPlan, type RunPreview, type ScopeAction, type ScopeRefusal, type ScopeRefusalCode } from './types';
import { findConflicts, MAX_PROJECTS, readLimits, validateConfig } from './validate';

export interface ProjectServiceDeps {
  repo: ProjectRepository;
  tabs: Pick<TabsPort, 'get' | 'getActive'>;
  /** Where model calls would go now. Read again for every check. */
  modelFacts: () => Promise<ModelFacts>;
  /** Tests only. Default: random hexadecimal, which cannot spell a name. */
  newProjectId?: () => string;
  /** Changes when the browser restarts. Tab ids are reused after that, so runs of an earlier session are stopped. */
  browserSession?: () => Promise<string>;
  /** Reads where a page shows the signed-in account. Without it, a role with a remembered account cannot be used. */
  readAccount?: AccountReader;
  /** How long a page may take to show the account. */
  accountWaitMs?: number;
  now?: () => number;
}

export interface GuardRequest {
  run: ProjectRunRef;
  tabId: number;
  action: ScopeAction;
  /** The destination of a `navigate`. Every other action is judged by the tab's own address. */
  url?: string;
  /** The account the caller knows is signed in, on top of what the page shows. A different one stops the run. */
  accountRef?: string;
  /** Judges without counting. */
  dryRun?: boolean;
}
export type GuardDecision = { ok: true; projectId: string; environmentId: string; action: ScopeAction; used: RunPlan['used']; /** The page shows the remembered account of this role. */ confirmedRole?: string } | ScopeRefusal;

export type RunDestination = { kind: 'local'; key: string } | { kind: 'repository'; repository: string } | { kind: 'worksheet'; ref: string };

export interface PreviewInput {
  projectId: string;
  environmentId: string;
  startUrls: unknown;
  /** Default: what the environment allows, without `mutate`. */
  actions?: unknown;
  roleId?: string;
  limits?: unknown;
  useModel?: boolean;
}

export type ActiveProject = { ok: true; projectId: string; projectName: string; environmentId: string; environmentLabel: string } | ScopeRefusal;

const ERROR_CODES: Partial<Record<ScopeRefusalCode, ErrorCode>> = { PLAN_STALE: 'APPROVAL_STALE', PLAN_EXPIRED: 'APPROVAL_STALE', LIMIT_REACHED: 'BUDGET_EXCEEDED', PLAN_NOT_FOUND: 'NOT_FOUND', ACCOUNT_NOT_SEEN: 'AUTH_REQUIRED', INVALID_URL: 'INVALID_ACTION' };
export const scopeError = (r: ScopeRefusal): AgentError => new AgentError(ERROR_CODES[r.code] ?? 'POLICY_BLOCKED', r.reason, false, { scopeCode: r.code });
const invalid = (message: string, problems?: ProjectProblem[]) => new AgentError('INVALID_ACTION', message, false, problems && { problems });
const describe = (problems: readonly ProjectProblem[]) => problems.map((p) => `${p.path}: ${p.message}`).join(' ');

/** Ended runs kept per project. */
const KEEP_ENDED = 20;
const MAX_START_URLS = 50;
const ACCOUNT_WAIT_MS = 3_000;
const OTHER_ACCOUNT = 'The signed-in account is not the one this run was approved for.';
const ENDED: readonly RunPlan['status'][] = ['cancelled', 'finished', 'stopped'];

const roleOf = (profiles: readonly ProjectProfile[], plan: Pick<RunPlan, 'projectId' | 'roleId'>) => profiles.find((p) => p.id === plan.projectId)?.config.roles.find((r) => r.id === plan.roleId);

/** What an action does to the page, or undefined for tab management that shows no page. */
function kindOf(action: BrowserAction, sensitive: boolean): ScopeAction | undefined {
  switch (action.type) {
    case 'listTabs':
    case 'switchTab':
    case 'closeTab':
      return undefined;
    case 'navigate':
    case 'openTab':
    case 'back':
    case 'forward':
    case 'reload':
      return 'navigate';
    case 'snapshot':
    case 'extractText':
    case 'inspectPage':
    case 'waitFor':
    case 'scroll':
      return 'observe';
    case 'screenshot':
      return 'capture';
    default:
      // SecurityPolicy already recognises submitting, sending, deleting and controls it cannot read.
      return sensitive ? 'mutate' : 'interact';
  }
}

export class ProjectService implements ActionScopePort {
  private readonly now: () => number;
  private readonly newProjectId: () => string;
  private queue: Promise<unknown> = Promise.resolve();
  /** Tab id to plan id, for every tab that belongs to a run. */
  private held: Promise<Map<number, string>> | undefined;

  constructor(private readonly d: ProjectServiceDeps) {
    this.now = d.now ?? Date.now;
    this.newProjectId = d.newProjectId ?? (() => `prj_${crypto.randomUUID().replaceAll('-', '')}`);
  }

  // ---- Profiles ----

  async list(): Promise<{ projects: ProjectProfile[]; selectedId?: string }> {
    const [projects, selected] = await Promise.all([this.d.repo.listProfiles(), this.d.repo.getSelected()]);
    return { projects, ...(projects.some((p) => p.id === selected) && { selectedId: selected! }) };
  }

  /** Every problem of a configuration, conflicts with other active projects included. */
  async validate(config: unknown, id?: string): Promise<ProjectProblem[]> {
    const v = validateConfig(config);
    return v.ok ? findConflicts(id, v.config, await this.d.repo.listProfiles()) : v.problems;
  }

  save(input: { id?: string; revision?: number; config: unknown; active: boolean }): Promise<ProjectProfile> {
    return this.exclusive(async () => {
      const v = validateConfig(input.config);
      if (!v.ok) throw invalid(`The project was not saved. ${describe(v.problems)}`, v.problems);
      const profiles = await this.d.repo.listProfiles();
      const current = input.id === undefined ? undefined : profiles.find((p) => p.id === input.id);
      if (input.id !== undefined && !current) throw new AgentError('NOT_FOUND', 'Project not found.', false);
      const active = input.active === true;
      const conflicts = active ? findConflicts(current?.id, v.config, profiles) : [];
      if (conflicts.length) throw invalid(`The project was not saved. ${describe(conflicts)} Change it, or save the project as inactive.`, conflicts);
      if (current && current.revision === input.revision && current.active === active && canonicalJson(current.config) === canonicalJson(v.config)) return current;
      const next = await this.write(v.config, active, profiles, current, input.revision);
      await this.refreshPlans(next.id);
      return next;
    });
  }

  /**
   * A copy to edit. It is inactive and has no repository, worksheets or
   * accounts: those belong to one project. Plans, approvals and tabs stay with
   * the original.
   */
  clone(id: string, name: string): Promise<ProjectProfile> {
    return this.exclusive(async () => {
      const profiles = await this.d.repo.listProfiles();
      const source = profiles.find((p) => p.id === id);
      if (!source) throw new AgentError('NOT_FOUND', 'Project not found.', false);
      const { repository: _repository, ...rest } = structuredClone(source.config);
      const v = validateConfig({ ...rest, name, worksheets: [], roles: rest.roles.map(({ id: roleId, label }) => ({ id: roleId, label })) });
      if (!v.ok) throw invalid(describe(v.problems), v.problems);
      return this.write(v.config, false, profiles, undefined, undefined);
    });
  }

  remove(id: string): Promise<void> {
    return this.exclusive(async () => {
      if ((await this.d.repo.listPlans(id)).some((p) => p.tabIds.length)) throw new AgentError('INVALID_STATE', 'A run of this project still holds a tab. Cancel it first.', false);
      await this.d.repo.deleteProfile(id);
      if ((await this.d.repo.getSelected()) === id) await this.d.repo.setSelected(undefined);
    });
  }

  async select(id: string | undefined): Promise<void> {
    if (id !== undefined && !(await this.d.repo.listProfiles()).some((p) => p.id === id)) throw new AgentError('NOT_FOUND', 'Project not found.', false);
    await this.d.repo.setSelected(id);
  }

  /** The project of the active tab. With `expectedId`, any other project is refused (the panel may show a stale choice). */
  async resolveActive(expectedId?: string): Promise<ActiveProject> {
    const [tab, profiles] = await Promise.all([this.d.tabs.getActive(), this.d.repo.listProfiles()]);
    const r = resolvePage(profiles, tab?.url);
    if (!r.ok) return r;
    if (expectedId !== undefined && r.project.id !== expectedId) return refuse('WRONG_PROJECT', `The active page belongs to "${r.project.config.name}", not to the chosen project.`);
    return { ok: true, projectId: r.project.id, projectName: r.project.config.name, environmentId: r.environment.id, environmentLabel: r.environment.label };
  }

  /**
   * What a page of this project shows at `selector`, for the owner to confirm,
   * and the fingerprint to keep. The text itself is not stored.
   */
  async readAccount(id: string, selector: string, tabId: number): Promise<{ shown: string; mark: string }> {
    const page = resolvePage(await this.d.repo.listProfiles(), (await this.d.tabs.get(tabId)).url);
    if (!page.ok) throw scopeError(page);
    if (page.project.id !== id) throw scopeError(refuse('WRONG_PROJECT', 'The active page belongs to another project.'));
    if (!this.d.readAccount) throw new AgentError('INVALID_STATE', 'The page cannot be read.', false);
    const { matches, text } = await this.d.readAccount(tabId, selector);
    if (matches !== 1) throw invalid(matches ? `${matches} visible places match. Choose one.` : 'Nothing visible on the active page matches.');
    if (text === undefined) throw invalid('This place holds no text, or too much. Choose the account name only.');
    return { shown: text, mark: await markOf(text) };
  }

  // ---- Run plans ----

  preview(input: PreviewInput): Promise<RunPreview> {
    return this.exclusive(async () => {
      const [profiles, model] = await Promise.all([this.d.repo.listProfiles(), this.d.modelFacts()]);
      const profile = profiles.find((p) => p.id === input.projectId);
      if (!profile) throw new AgentError('NOT_FOUND', 'Project not found.', false);
      if (!profile.active) throw new AgentError('INVALID_STATE', 'This project is inactive. Activate it first.', false);
      const { config } = profile;
      const environment = config.environments.find((e) => e.id === input.environmentId);
      if (!environment) throw new AgentError('NOT_FOUND', 'The project has no such environment.', false);

      const requested = input.actions === undefined ? environment.allow.filter((a) => a !== 'mutate') : input.actions;
      if (!Array.isArray(requested) || requested.some((a) => !SCOPE_ACTIONS.includes(a as ScopeAction))) throw invalid(`Known actions: ${SCOPE_ACTIONS.join(', ')}.`);
      const forbidden = requested.filter((a: ScopeAction) => !environment.allow.includes(a));
      if (forbidden.length) throw scopeError(refuse('ACTION_NOT_ALLOWED', `${environment.label} does not allow: ${forbidden.join(', ')}.`));
      const actions = SCOPE_ACTIONS.filter((a) => a === 'observe' || requested.includes(a));

      const role = input.roleId === undefined ? undefined : config.roles.find((r) => r.id === input.roleId);
      if (input.roleId !== undefined && !role) throw new AgentError('NOT_FOUND', 'The project has no such role.', false);
      const account = role?.accountRef === undefined ? undefined : checkAccount(profiles, profile.id, role.accountRef);
      if (account) throw scopeError(account);

      const { limits, problems } = readLimits(input.limits, config.limits);
      if (problems.length) throw invalid(describe(problems), problems);
      const useModel = input.useModel === true;
      if (useModel && limits.maxModelCalls === 0) throw invalid('This project allows no model calls.');

      if (!Array.isArray(input.startUrls) || !input.startUrls.length || input.startUrls.length > MAX_START_URLS) throw invalid(`Give 1–${MAX_START_URLS} start pages.`);
      const startUrls: string[] = [];
      const skipped: RunPreview['skipped'] = [];
      for (const url of input.startUrls as unknown[]) {
        if (typeof url === 'string' && scrubSecrets(url) !== url) throw invalid('A start page address contains a secret or token. Remove it.');
        const s = decideScope(profiles, { url: url as string, action: 'navigate' });
        if (!s.ok && s.code === 'EXCLUDED_PATH' && s.projectId === profile.id && s.environmentId === environment.id) skipped.push({ url: url as string, reason: s.reason });
        else if (!s.ok) throw scopeError(s);
        else if (s.projectId !== profile.id || s.environmentId !== environment.id) throw scopeError(refuse('WRONG_PROJECT', 'A start page belongs to another project or environment.'));
        else if (!startUrls.includes(url as string)) startUrls.push(url as string);
      }
      if (!startUrls.length) throw scopeError(refuse('EXCLUDED_PATH', 'Every start page is excluded.'));

      const choice: RunChoice = { environmentId: environment.id, ...(role && { roleId: role.id }), startUrls, actions, limits, useModel };
      const plan: RunPlan = { ...choice, schemaVersion: PROJECT_SCHEMA_VERSION, id: newId('run_'), projectId: profile.id, digest: await runDigest(profile, choice, model), status: 'preview', tabIds: [], used: { pages: 0, actions: 0, modelCalls: 0 }, createdAt: this.now() };
      const plans = await this.d.repo.listPlans(profile.id);
      const unused = (p: RunPlan) => !p.tabIds.length && (p.status === 'preview' || p.status === 'stale' || (p.status === 'approved' && !!planRefusal(p, this.now())));
      const old = [...plans.filter(unused), ...plans.filter((p) => ENDED.includes(p.status)).slice(KEEP_ENDED)];
      await this.d.repo.savePlans([plan], old.map((p) => p.id));

      return {
        plan,
        projectName: config.name,
        environment: { id: environment.id, label: environment.label, kind: environment.kind, sites: environment.sites, excludedPaths: environment.excludedPaths },
        skipped,
        refusedActions: SCOPE_ACTIONS.filter((a) => !actions.includes(a)).map((action) => ({ action, reason: environment.allow.includes(action) ? 'Not requested for this run.' : `Not allowed in ${environment.label}.` })),
        ...(role && { role: { label: role.label, ...(role.accountRef !== undefined && { accountRef: role.accountRef }), checked: role.signedIn !== undefined } }),
        estimate: { startPages: startUrls.length, maxPages: limits.maxPages, maxActions: limits.maxActions, maxMinutes: limits.maxMinutes },
        model: useModel ? { used: true, maxCalls: limits.maxModelCalls, ...model } : { used: false, maxCalls: 0 },
        destinations: { local: resultsKey(plan), ...(config.repository !== undefined && { repository: config.repository }), worksheets: config.worksheets },
      };
    });
  }

  /** The owner's approval of exactly what was previewed. Changes on the site need their own confirmation. */
  approve(ref: ProjectRunRef, confirmChanges: boolean): Promise<RunPlan> {
    return this.exclusive(async () => {
      const plan = await this.current(ref);
      if (!('id' in plan)) throw scopeError(plan);
      if (plan.status !== 'preview') throw scopeError(planRefusal(plan, this.now()) ?? refuse('PLAN_ENDED', 'This run is already approved.'));
      if (plan.actions.includes('mutate') && confirmChanges !== true) throw scopeError(refuse('AUTHORIZATION_REQUIRED', 'This run may change data on the site. Confirm that separately.'));
      return this.put({ ...plan, status: 'approved', approvedAt: this.now() });
    });
  }

  /**
   * Starts an approved run on a tab, or gives a started one another tab. The
   * tab must show a page of its environment or be empty. Without a tab, the
   * run gets its tabs later the same way.
   */
  async start(ref: ProjectRunRef, tabId?: number): Promise<RunPlan> {
    // Before anything is approved for good: the owner can still sign in as the right account. A page that shows none is judged later.
    const account = tabId === undefined ? undefined : await this.seen(ref.planId, tabId, false);
    return this.exclusive(async () => {
      const plan = await this.current(ref);
      if (!('id' in plan)) throw scopeError(plan);
      const no = planRefusal(plan, this.now());
      if (no) throw scopeError(no);
      if (tabId !== undefined) {
        await this.assertFree(tabId, plan.id);
        const { url } = await this.d.tabs.get(tabId);
        if (!/^(about:blank|chrome:\/\/newtab\/?)?$/.test(url)) {
          const s = this.inRun(plan, decideScope(await this.d.repo.listProfiles(), { url, action: 'observe' }));
          if (!s.ok) throw scopeError(s);
        }
      }
      if (account === 'other') throw scopeError(refuse('ACCOUNT_CHANGED', `${OTHER_ACCOUNT} Sign in as that account, then start again.`));
      const session = await this.d.browserSession?.();
      return this.put({ ...plan, status: 'running', startedAt: plan.startedAt ?? this.now(), ...(session !== undefined && { browserSession: session }), tabIds: [...new Set([...plan.tabIds, ...(tabId === undefined ? [] : [tabId])])] });
    });
  }

  /**
   * Ends a run and releases its tabs. Work that names the run is refused from
   * here on; a released tab is an ordinary tab again.
   */
  end(planId: string, status: 'cancelled' | 'finished'): Promise<RunPlan> {
    return this.exclusive(async () => {
      const plan = await this.d.repo.getPlan(planId);
      if (!plan) throw scopeError(refuse('PLAN_NOT_FOUND', 'Run not found.'));
      if (ENDED.includes(plan.status) && !plan.tabIds.length) return plan;
      return this.put({ ...plan, status: ENDED.includes(plan.status) ? plan.status : status, tabIds: [] });
    });
  }

  /** Runs of a project, newest first, each re-checked against the configuration as it is now. */
  plans(projectId: string): Promise<RunPlan[]> {
    return this.exclusive(() => this.refreshPlans(projectId));
  }

  async onTabRemoved(tabId: number): Promise<void> {
    if (!(await this.tabs()).has(tabId)) return;
    await this.exclusive(async () => {
      const planId = (await this.tabs()).get(tabId);
      const plan = planId && (await this.d.repo.getPlan(planId));
      if (plan) await this.put({ ...plan, tabIds: plan.tabIds.filter((t) => t !== tabId) });
    });
  }

  // ---- Guard ----

  /**
   * Whether a run may do this now, counting it if so. For work that does not
   * go through BrowserController; actions that do are judged by `check`, so
   * calling both counts twice.
   */
  async authorize(req: GuardRequest): Promise<GuardDecision> {
    const account = await this.seen(req.run.planId, req.tabId, req.action !== 'navigate');
    return this.exclusive(async () => this.judge(await this.current(req.run), { ...req, account }));
  }

  /** Whether a started run still covers reading this address. Counts nothing and looks at no tab: opening the page and reading it are judged again. */
  covers(ref: ProjectRunRef, url: string): Promise<{ ok: true } | ScopeRefusal> {
    return this.exclusive(async () => {
      const plan = await this.current(ref);
      if (!('id' in plan)) return plan;
      const no = this.notRunning(plan);
      if (no) return no;
      const s = this.inRun(plan, decideScope(await this.d.repo.listProfiles(), { url, action: 'observe' }, plan.actions));
      return s.ok ? { ok: true } : s;
    });
  }

  /** Counts one model call before it is made. */
  authorizeModelCall(ref: ProjectRunRef): Promise<{ ok: true; used: RunPlan['used'] } | ScopeRefusal> {
    return this.exclusive(async () => {
      const plan = await this.current(ref);
      if (!('id' in plan)) return plan;
      const no = this.notRunning(plan);
      if (no) return no;
      if (!plan.useModel) return refuse('ACTION_NOT_ALLOWED', 'This run was approved without a model.');
      const count = countAction(plan, 'model');
      if (count.ok) await this.put({ ...plan, used: count.used });
      return count;
    });
  }

  /** Whether results of this run may go there: its own local key, or a destination of its own project. Publishing has its own approval. */
  authorizeDestination(ref: ProjectRunRef, to: RunDestination): Promise<{ ok: true } | ScopeRefusal> {
    return this.exclusive(async () => {
      const plan = await this.current(ref);
      if (!('id' in plan)) return plan;
      // A finished run still has findings to file; anything else that ended, or is stale, does not.
      const no = plan.status === 'finished' ? undefined : this.notRunning(plan);
      if (no) return no;
      const wrong = refuse('WRONG_DESTINATION', 'This is not a destination of the run\'s project.');
      if (to.kind === 'local') return to.key === resultsKey(plan) ? { ok: true } : wrong;
      const profiles = await this.d.repo.listProfiles();
      if (to.kind === 'repository') {
        const r = resolveRepository(profiles, plan.projectId);
        if (!r.ok) return r;
        return r.repository.toLowerCase() === to.repository.toLowerCase() ? { ok: true } : wrong;
      }
      const owners = profiles.filter((p) => p.active && p.config.worksheets.some((w) => w.ref === to.ref));
      return owners.length === 1 && owners[0]!.id === plan.projectId ? { ok: true } : wrong;
    });
  }

  /**
   * Called by BrowserController for every action, whoever asked for it. A tab
   * of a run is held to that run; work that names a run may only use its tabs.
   * Everything else passes: this layer only narrows.
   */
  async check(step: ActionScopeStep): Promise<AgentError | undefined> {
    const { action, tab, run } = step;
    const planId = tab && (await this.tabs()).get(tab.id);
    const kind = kindOf(action, step.sensitive === true);
    if (!run && (!planId || !kind)) return undefined;
    // Read before the queue: a slow page must not hold up other runs.
    const on = step.phase === 'landed' ? step.landed : tab;
    const account = kind && on ? await this.seen(run?.planId ?? planId!, on.id, kind !== 'navigate', step.phase === 'landed') : undefined;
    const refusal = await this.exclusive(async () => {
      if (run && action.type === 'listTabs') return refuse('ACTION_NOT_ALLOWED', 'A project run may not list tabs: they can belong to other projects.');
      const plan = await this.current(run ?? planId!);
      if (!('id' in plan)) return plan;
      const no = step.phase === 'landed' ? undefined : this.notRunning(plan);
      if (no) return no;
      if (tab && !plan.tabIds.includes(tab.id)) return refuse('TAB_NOT_IN_RUN', 'This tab does not belong to the run.');
      if (!kind) return undefined;
      if (step.phase === 'landed') return this.landed(plan, step, account);
      const dryRun = step.phase !== 'commit';
      if (step.frameUrl !== undefined) {
        const f = this.inRun(plan, decideScope(await this.d.repo.listProfiles(), { url: step.frameUrl, action: 'observe' }));
        if (!f.ok) return refuse(f.code, `Embedded frame: ${f.reason}`);
      }
      // A link is judged by where it leads as well as by where it is.
      const href = action.type === 'click' ? step.target?.href : undefined;
      const followed = href && /^https?:/i.test(href) && href.replace(/#.*$/, '') !== tab?.url.replace(/#.*$/, '') ? href : undefined;
      const d = await this.judge(plan, { tabId: tab?.id, action: step.phase === 'page' && kind !== 'navigate' ? 'observe' : kind, ...(step.url !== undefined && { url: step.url }), ...(followed !== undefined && { followed }), account, dryRun });
      return d.ok ? undefined : d;
    });
    return refusal && scopeError(refusal);
  }

  // ---- Internals ----

  /** A page load ended somewhere: the address must still be in the same project and environment. */
  private async landed(plan: RunPlan, step: ActionScopeStep, account: AccountState | undefined): Promise<ScopeRefusal | undefined> {
    const to = step.landed;
    if (!to) return undefined;
    const s = this.inRun(plan, decideScope(await this.d.repo.listProfiles(), { url: to.url, action: 'observe', ...(step.url !== undefined && { redirectedFrom: step.url }) }));
    if (!s.ok) return s;
    const now = step.action.type === 'openTab' ? await this.put({ ...plan, tabIds: [...new Set([...plan.tabIds, to.id])] }) : plan;
    return account === 'other' ? this.stopForAccount(now) : undefined;
  }

  private async judge(plan: RunPlan | ScopeRefusal, req: { tabId?: number | undefined; action: ScopeAction; url?: string; followed?: string; accountRef?: string; account?: AccountState | undefined; dryRun?: boolean }): Promise<GuardDecision> {
    if (!('id' in plan)) return plan;
    const no = this.notRunning(plan);
    if (no) return no;
    if (req.tabId !== undefined && !plan.tabIds.includes(req.tabId)) return refuse('TAB_NOT_IN_RUN', 'This tab does not belong to the run.');
    const profiles = await this.d.repo.listProfiles();
    const role = roleOf(profiles, plan);
    if (req.account === 'other' || (req.accountRef !== undefined && req.accountRef !== role?.accountRef)) return this.stopForAccount(plan);
    const url = req.action === 'navigate' && req.url !== undefined ? req.url : req.tabId === undefined ? '' : (await this.d.tabs.get(req.tabId)).url;
    const s = this.inRun(plan, decideScope(profiles, { url, action: req.action, ...(req.accountRef !== undefined && { accountRef: req.accountRef }) }, plan.actions));
    if (!s.ok) return s;
    if (!plan.actions.includes(s.action)) return refuse('ACTION_NOT_ALLOWED', `This run was approved without "${s.action}".`);
    if (req.followed !== undefined) {
      const f = this.inRun(plan, decideScope(profiles, { url: req.followed, action: 'navigate' }, plan.actions));
      if (!f.ok) return refuse(f.code, `The link was not followed. ${f.reason}`);
      if (!plan.actions.includes(f.action)) return refuse('ACTION_NOT_ALLOWED', `The link was not followed: this run was approved without "${f.action}".`);
    }
    // Opening a page stays possible: the way to the sign-in page may lead through it.
    if (role?.signedIn && req.action !== 'navigate' && req.account !== 'match') return refuse('ACCOUNT_NOT_SEEN', `The page does not show who is signed in. Sign in as the test account of "${role.label}", then continue.`);
    // A followed link loads a page, so it counts as one.
    const count = countAction(plan, req.followed !== undefined ? 'navigate' : req.action);
    if (!count.ok) return count;
    if (!req.dryRun && req.action !== 'observe') await this.put({ ...plan, used: count.used });
    return { ok: true, projectId: plan.projectId, environmentId: plan.environmentId, action: s.action, used: req.dryRun ? plan.used : count.used, ...(role?.signedIn && req.account === 'match' && { confirmedRole: role.id }) };
  }

  /** The account shown in a tab of a running plan, or undefined when there is nothing to compare: then `judge` refuses if the role needs it. */
  private async seen(planId: string, tabId: number, needed: boolean, newTab = false): Promise<AccountState | undefined> {
    const plan = await this.d.repo.getPlan(String(planId));
    if (!plan || ENDED.includes(plan.status) || !(newTab || plan.status === 'approved' || plan.tabIds.includes(tabId))) return undefined;
    const profiles = await this.d.repo.listProfiles();
    const mark = roleOf(profiles, plan)?.signedIn;
    if (!mark || !this.d.readAccount) return undefined;
    const tab = await this.d.tabs.get(tabId).catch(() => undefined);
    // Pages outside the run are not read, not even for this.
    if (!tab || !this.inRun(plan, decideScope(profiles, { url: tab.url, action: 'observe' })).ok) return undefined;
    return accountState(this.d.readAccount, tabId, mark, this.d.accountWaitMs ?? ACCOUNT_WAIT_MS, needed);
  }

  private async stopForAccount(plan: RunPlan): Promise<ScopeRefusal> {
    const reason = `${OTHER_ACCOUNT} The run was stopped.`;
    if (!ENDED.includes(plan.status)) await this.put({ ...plan, status: 'stopped', statusReason: reason });
    return refuse('ACCOUNT_CHANGED', reason);
  }

  private inRun(plan: RunPlan, s: ScopeDecision): ScopeDecision {
    if (s.ok && (s.projectId !== plan.projectId || s.environmentId !== plan.environmentId)) return refuse('WRONG_PROJECT', 'The page belongs to another project or environment than this run.');
    return s;
  }

  private notRunning(plan: RunPlan): ScopeRefusal | undefined {
    return planRefusal(plan, this.now()) ?? (plan.status === 'running' ? undefined : refuse('PLAN_NOT_APPROVED', 'This run has not been started.'));
  }

  /** The stored plan, marked stale if what was approved is no longer what is configured. */
  private async current(ref: ProjectRunRef | string): Promise<RunPlan | ScopeRefusal> {
    const plan = await this.d.repo.getPlan(typeof ref === 'string' ? ref : String(ref.planId));
    if (!plan) return refuse('PLAN_NOT_FOUND', 'Run not found.');
    if (typeof ref !== 'string' && ref.digest !== plan.digest) return refuse('PLAN_STALE', 'This is not the run plan that was reviewed. Review it again.');
    const profiles = await this.d.repo.listProfiles();
    const checked = await this.refresh(plan, profiles.find((p) => p.id === plan.projectId), await this.d.modelFacts());
    return checked.status === 'stale' ? planRefusal(checked, this.now())! : checked;
  }

  private async refresh(plan: RunPlan, profile: ProjectProfile | undefined, model: ModelFacts): Promise<RunPlan> {
    if (plan.status === 'stale' || plan.status === 'cancelled' || plan.status === 'stopped') return plan;
    if (profile?.active && (await runDigest(profile, plan, model)) === plan.digest) return plan;
    // Saved, so changing the configuration back does not revive the approval.
    return this.put({ ...plan, status: 'stale', statusReason: 'The project, its limits or the model settings changed after this run was reviewed. Review it again.' });
  }

  private async refreshPlans(projectId: string): Promise<RunPlan[]> {
    const [plans, profiles, model] = await Promise.all([this.d.repo.listPlans(projectId), this.d.repo.listProfiles(), this.d.modelFacts()]);
    const profile = profiles.find((p) => p.id === projectId);
    return Promise.all(plans.map((p) => (p.status === 'finished' ? p : this.refresh(p, profile, model))));
  }

  private async write(config: ProjectConfig, active: boolean, profiles: readonly ProjectProfile[], current: ProjectProfile | undefined, expected: number | undefined): Promise<ProjectProfile> {
    if (!current && profiles.length >= MAX_PROJECTS) throw new AgentError('INVALID_STATE', `At most ${MAX_PROJECTS} projects.`, false);
    const now = this.now();
    let id = current?.id ?? this.newProjectId();
    while (!current && profiles.some((p) => p.id.toLowerCase() === id.toLowerCase())) id = this.newProjectId();
    const next: ProjectProfile = { schemaVersion: PROJECT_SCHEMA_VERSION, id, revision: (current?.revision ?? 0) + 1, active, config, createdAt: current?.createdAt ?? now, updatedAt: now };
    if (current && expected === undefined) throw invalid('Say which revision you edited.');
    await this.d.repo.saveProfile(next, expected);
    return next;
  }

  private async assertFree(tabId: number, planId: string): Promise<void> {
    const holder = (await this.tabs()).get(tabId);
    if (holder && holder !== planId) throw scopeError(refuse('TAB_NOT_IN_RUN', 'This tab belongs to another run. Cancel that run first.'));
  }

  private async put(plan: RunPlan): Promise<RunPlan> {
    await this.d.repo.savePlans([plan]);
    const held = await this.tabs();
    for (const [tab, id] of held) if (id === plan.id) held.delete(tab);
    for (const tab of plan.tabIds) held.set(tab, plan.id);
    return plan;
  }

  private tabs(): Promise<Map<number, string>> {
    return (this.held ??= this.loadTabs().catch((e: unknown) => {
      this.held = undefined;
      throw e;
    }));
  }

  private async loadTabs(): Promise<Map<number, string>> {
    const session = await this.d.browserSession?.();
    const plans = (await this.d.repo.listPlans()).filter((p) => p.tabIds.length);
    const lost = plans.filter((p) => session !== undefined && p.browserSession !== session);
    if (lost.length) await this.d.repo.savePlans(lost.map((p) => ({ ...p, status: 'stopped', statusReason: 'The browser was restarted. Review the run again.', tabIds: [] })));
    return new Map(plans.filter((p) => !lost.includes(p)).flatMap((p) => p.tabIds.map((t) => [t, p.id] as const)));
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
