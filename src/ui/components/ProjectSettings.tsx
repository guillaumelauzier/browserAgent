import { useEffect, useState } from 'react';
import { ENVIRONMENT_KINDS, SCOPE_ACTIONS, type AccountMark, type EnvironmentKind, type ProjectProblem, type ProjectProfile, type RunPlan, type RunPreview, type ScopeAction } from '../../projects/types';
import type { ProjectListView } from '../../shared/types/projectMessages';
import { request } from '../api/client';
import { useBackground } from '../hooks/useBackground';
import { Badge, Button, Card, Field, Input, Select, TextArea, Toggle } from './primitives';
import { accountRoles, emptyForm, fromForm, newEnvironment, toForm, type EnvironmentForm, type ProjectForm } from './projectForm';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const ACTION_LABELS: Record<ScopeAction, string> = { observe: 'Read pages', navigate: 'Open pages', capture: 'Take screenshots', interact: 'Use controls (menus, filters, fields)', mutate: 'Change data (submit, save, delete)' };
const LIMITS = [['maxPages', 'Pages'], ['maxActions', 'Actions'], ['maxMinutes', 'Minutes'], ['maxModelCalls', 'Model calls']] as const;

function EnvironmentEditor({ e, onChange, onRemove }: { e: EnvironmentForm; onChange: (e: EnvironmentForm) => void; onRemove?: () => void }) {
  const set = (patch: Partial<EnvironmentForm>) => onChange({ ...e, ...patch });
  return (
    <fieldset className="memory-record">
      <legend className="small">Environment: {e.label}</legend>
      <div className="grid-2">
        <Field label="Environment id"><Input value={e.id} onChange={(x) => set({ id: x.target.value })} /></Field>
        <Field label="Label"><Input value={e.label} onChange={(x) => set({ label: x.target.value })} /></Field>
        <Field label="Kind">
          <Select value={e.kind} onChange={(x) => set({ kind: x.target.value as EnvironmentKind })}>
            {ENVIRONMENT_KINDS.map((k) => <option key={k}>{k}</option>)}
          </Select>
        </Field>
      </div>
      <Field label="Sites" hint="One per line, for example https://www.example.test. Exact host and port; add “ +subdomains” to a line to include them.">
        <TextArea rows={2} value={e.sites} onChange={(x) => set({ sites: x.target.value })} />
      </Field>
      <Field label="Excluded paths" hint="One per line, for example /admin or /users/*/edit.">
        <TextArea rows={2} value={e.excluded} onChange={(x) => set({ excluded: x.target.value })} />
      </Field>
      {SCOPE_ACTIONS.filter((a) => a !== 'observe').map((a) => (
        <Toggle key={a} checked={e.allow.includes(a)} onChange={(on) => set({ allow: on ? [...e.allow, a] : e.allow.filter((x) => x !== a) })} label={ACTION_LABELS[a]} />
      ))}
      <div className="muted small">Changing data also needs your confirmation for each run, and sensitive actions still ask for approval.</div>
      {onRemove && <div className="row end"><Button size="sm" variant="ghost" onClick={onRemove}>Remove environment</Button></div>}
    </fieldset>
  );
}

/** Where the site shows who is signed in. The background reads it; only a fingerprint is kept. */
function SignedInEditor({ label, value, projectId, onChange }: { label: string; value: Partial<AccountMark>; projectId: string | undefined; onChange: (v: Partial<AccountMark>) => void }) {
  const { activeTab } = useBackground();
  const [note, setNote] = useState('');
  const tabId = activeTab.tab?.id;
  const selector = value.selector?.trim() ?? '';
  const read = () => void request({ type: 'projectReadAccount', id: projectId!, selector, tabId: tabId! })
    .then(({ shown, mark }) => { onChange({ selector, mark }); setNote(`The active page shows “${shown}”. If that is the test account, save the project. The name itself is not stored.`); })
    .catch((e: unknown) => setNote(errText(e)));
  return (
    <fieldset className="memory-record">
      <legend className="small">Signed-in account: {label}</legend>
      <Field label={`Where the site shows the account of ${label}`} hint="A CSS selector for the account name only, for example #account-name. Leave empty if the account should not be checked.">
        <Input value={value.selector ?? ''} onChange={(e) => { onChange({ selector: e.target.value }); setNote(''); }} />
      </Field>
      <div className="row wrap">
        <Button size="sm" disabled={!projectId || !selector || tabId === undefined} onClick={read}>Remember the account</Button>
        <span className="muted small">{value.mark ? 'Remembered. A run with this role stops when another account is signed in.' : projectId ? 'Not checked yet. Sign in as this account in the active tab first.' : 'Save the project first.'}</span>
      </div>
      {note && <div className="small" role="status">{note}</div>}
    </fieldset>
  );
}

function Editor({ project, onDone }: { project?: ProjectProfile; onDone: (saved?: ProjectProfile) => void }) {
  const [f, setF] = useState<ProjectForm>(() => (project ? toForm(project.config) : emptyForm()));
  const [active, setActive] = useState(project?.active ?? true);
  const [problems, setProblems] = useState<ProjectProblem[] | null>(null);
  const [error, setError] = useState('');
  const set = (patch: Partial<ProjectForm>) => setF({ ...f, ...patch });
  const id = project && { id: project.id };
  const validate = () => void request({ type: 'projectValidate', ...id, config: fromForm(f) }).then((p) => { setProblems(p); setError(''); }).catch((e: unknown) => setError(errText(e)));
  const save = () => void request({ type: 'projectSave', ...id, ...(project && { revision: project.revision }), config: fromForm(f), active }).then(onDone).catch((e: unknown) => setError(errText(e)));
  return (
    <div className="memory-record" data-testid="project-editor">
      <Field label="Project name"><Input value={f.name} onChange={(e) => set({ name: e.target.value })} /></Field>
      {f.environments.map((e, i) => (
        <EnvironmentEditor key={i} e={e} onChange={(next) => set({ environments: f.environments.map((x, j) => (j === i ? next : x)) })} {...(f.environments.length > 1 && { onRemove: () => set({ environments: f.environments.filter((_, j) => j !== i) }) })} />
      ))}
      <div className="row"><Button size="sm" onClick={() => set({ environments: [...f.environments, newEnvironment(f.environments.length)] })}>Add environment</Button></div>
      <Field label="Repository" hint="owner/name. Findings of this project may only go there."><Input value={f.repository} onChange={(e) => set({ repository: e.target.value })} /></Field>
      <Field label="Test roles" hint="One per line: id | label | test account name. Local names only, never a password or an address."><TextArea rows={2} value={f.roles} onChange={(e) => set({ roles: e.target.value })} /></Field>
      {accountRoles(f).map((r) => <SignedInEditor key={r.accountRef} label={r.label} projectId={project?.active ? project.id : undefined} value={f.signedIn[r.accountRef] ?? {}} onChange={(v) => setF((x) => ({ ...x, signedIn: { ...x.signedIn, [r.accountRef]: v } }))} />)}
      <div className="grid-2">
        <Field label="Worksheets" hint="One per line: local name | label"><TextArea rows={2} value={f.worksheets} onChange={(e) => set({ worksheets: e.target.value })} /></Field>
        <Field label="Customer profiles" hint="One per line: id | version"><TextArea rows={2} value={f.icp} onChange={(e) => set({ icp: e.target.value })} /></Field>
        {LIMITS.map(([k, label]) => (
          <Field key={k} label={`${label} per run`}><Input type="number" value={f.limits[k]} onChange={(e) => set({ limits: { ...f.limits, [k]: e.target.value } })} /></Field>
        ))}
      </div>
      <Toggle checked={active} onChange={setActive} label="Active" description="Only an active project claims its sites, repository and accounts." />
      {problems && (problems.length ? <ul className="result-error small" role="alert">{problems.map((p, i) => <li key={i}><code>{p.path}</code> {p.message}</li>)}</ul> : <div className="small" role="status">No problems found.</div>)}
      {error && <div className="result-error small" role="alert">{error}</div>}
      <div className="row end">
        <Button size="sm" variant="ghost" onClick={() => onDone()}>Close</Button>
        <Button size="sm" onClick={validate}>Validate</Button>
        <Button size="sm" variant="primary" onClick={save}>Save project</Button>
      </div>
    </div>
  );
}

/** What an approval covers. */
export function RunScope({ p }: { p: RunPreview }) {
  const { environment: env, destinations: to, estimate } = p;
  return (
    <ul className="small">
      <li>Sites: {env.sites.map((s) => s.origin + (s.includeSubdomains ? ' and subdomains' : '')).join(', ')}</li>
      <li>Start pages: {p.plan.startUrls.join(', ')}</li>
      <li>Excluded: {env.excludedPaths.join(', ') || 'nothing'}</li>
      {p.skipped.map((s) => <li key={s.url}>Skipped {s.url}: {s.reason}</li>)}
      <li>Will: {p.plan.actions.map((a) => ACTION_LABELS[a]).join('; ')}</li>
      {p.refusedActions.length > 0 && <li>Will not: {p.refusedActions.map((a) => `${ACTION_LABELS[a.action]} (${a.reason})`).join('; ')}</li>}
      <li>{p.role ? `Test role: ${p.role.label}. ${p.role.checked ? `The signed-in account must be “${p.role.accountRef}”; another one stops the run` : 'Nothing checks which account is signed in'}` : 'Test role: none. Nothing checks who is signed in'}</li>
      <li>At most {estimate.maxPages} pages, {estimate.maxActions} actions and {estimate.maxMinutes} minutes, starting from {estimate.startPages} page(s)</li>
      <li>{p.model.used ? `Model: at most ${p.model.maxCalls} calls to ${p.model.model || 'no model'} at ${p.model.origin ?? 'no provider'}; page text ${p.model.textAllowed ? 'may' : 'may not'} be sent, screenshots ${p.model.screenshotsAllowed ? 'may' : 'may not'}` : 'Model: not used'}</li>
      <li>Results: this device ({to.local}). Repository: {to.repository ?? 'none'}. Worksheets: {to.worksheets.map((w) => w.label).join(', ') || 'none'}</li>
    </ul>
  );
}

function PreviewView({ p, onDone, onError }: { p: RunPreview; onDone: () => void; onError: (m: string) => void }) {
  const [confirmed, setConfirmed] = useState(false);
  const changes = p.plan.actions.includes('mutate');
  const { environment: env } = p;
  const approve = () => void request({ type: 'projectPlanApprove', planId: p.plan.id, digest: p.plan.digest, confirmChanges: confirmed }).then(onDone).catch((e: unknown) => onError(errText(e)));
  return (
    <div className="memory-record" data-testid="run-preview">
      <strong>{p.projectName}: {env.label} ({env.kind})</strong>
      <RunScope p={p} />
      {changes && <Toggle checked={confirmed} onChange={setConfirmed} label={`This run may change data on ${env.label}`} description="Sensitive actions still ask for approval one by one." />}
      <div className="row end"><Button size="sm" variant="primary" disabled={changes && !confirmed} onClick={approve}>Approve this run</Button></div>
    </div>
  );
}

function RunPlanner({ project }: { project: ProjectProfile }) {
  const { activeTab } = useBackground();
  const environments = project.config.environments;
  const [envId, setEnvId] = useState(environments[0]!.id);
  const env = environments.find((e) => e.id === envId) ?? environments[0]!;
  const [urls, setUrls] = useState('');
  const [roleId, setRoleId] = useState('');
  const [changes, setChanges] = useState(false);
  const [useModel, setUseModel] = useState(false);
  const [preview, setPreview] = useState<RunPreview | null>(null);
  const [plans, setPlans] = useState<RunPlan[]>([]);
  const [error, setError] = useState('');
  const load = () => void request({ type: 'projectPlanList', projectId: project.id }).then((l) => setPlans(l.filter((p) => p.status !== 'preview'))).catch((e: unknown) => setError(errText(e)));
  useEffect(load, [project.id, project.revision]);
  const act = (work: () => Promise<unknown>) => () => {
    setError('');
    void work().catch((e: unknown) => setError(errText(e))).then(load);
  };
  const start = urls.split('\n').map((x) => x.trim()).filter(Boolean);
  const review = async () => {
    setPreview(null);
    setPreview(await request({ type: 'projectPlanPreview', projectId: project.id, environmentId: env.id, startUrls: start.length ? start : [`${env.sites[0]!.origin}/`], actions: env.allow.filter((a) => a !== 'mutate' || changes), useModel, ...(roleId && { roleId }) }));
  };
  const tabId = activeTab.tab?.id;
  return (
    <div data-testid="run-planner">
      <div className="grid-2">
        <Field label="Run on"><Select value={env.id} onChange={(e) => setEnvId(e.target.value)}>{environments.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}</Select></Field>
        <Field label="Role"><Select value={roleId} onChange={(e) => setRoleId(e.target.value)}><option value="">None</option>{project.config.roles.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}</Select></Field>
      </div>
      <Field label="Start pages" hint={`One address per line. Empty: ${env.sites[0]!.origin}/`}><TextArea rows={2} value={urls} onChange={(e) => setUrls(e.target.value)} /></Field>
      {env.allow.includes('mutate') && <Toggle checked={changes} onChange={setChanges} label="Ask to change data in this run" />}
      <Toggle checked={useModel} onChange={setUseModel} label="Use the model in this run" />
      <div className="row end"><Button size="sm" onClick={act(review)}>Preview run</Button></div>
      {preview && <PreviewView p={preview} onError={setError} onDone={() => { setPreview(null); setError(''); load(); }} />}
      {error && <div className="result-error small" role="alert">{error}</div>}
      <ul className="memory-list" aria-label="Runs">
        {plans.map((p) => (
          <li key={p.id} className="memory-record" data-testid="run-plan">
            <div className="row wrap">
              <Badge tone={p.status === 'approved' || p.status === 'running' ? 'success' : p.status === 'stale' ? 'warning' : 'neutral'}>{p.status}</Badge>
              <span className="small">{environments.find((e) => e.id === p.environmentId)?.label ?? p.environmentId}, {new Date(p.createdAt).toLocaleString()}: {p.used.pages}/{p.limits.maxPages} pages, {p.used.actions}/{p.limits.maxActions} actions</span>
              {p.status === 'approved' && <Button size="sm" disabled={tabId === undefined} onClick={act(() => request({ type: 'projectRunStart', planId: p.id, digest: p.digest, tabId: tabId! }))}>Start on the active tab</Button>}
              {(p.status === 'approved' || p.status === 'running' || p.tabIds.length > 0) && <Button size="sm" variant="ghost" onClick={act(() => request({ type: 'projectRunCancel', planId: p.id }))}>Cancel run</Button>}
            </div>
            {p.statusReason && <div className="muted small">{p.statusReason}</div>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Settings → Projects (#344): profiles and the run preview. Every rule is applied in the background. */
export function ProjectSettings() {
  const [view, setView] = useState<ProjectListView>({ projects: [] });
  const [editing, setEditing] = useState<ProjectProfile | 'new' | null>(null);
  const [error, setError] = useState('');
  const chosen = view.projects.find((p) => p.id === view.selectedId);
  const act = (work: () => Promise<ProjectListView>) => {
    setError('');
    setEditing(null);
    void work().then(setView).catch((e: unknown) => setError(errText(e)));
  };
  const choose = (id: string | null) => act(() => request({ type: 'projectSelect', id }));
  useEffect(() => act(() => request({ type: 'projectList' })), []);
  return (
    <Card title="Projects" actions={<Button size="sm" onClick={() => setEditing('new')}>New project</Button>}>
      <div className="muted small">A project ties sites, allowed actions, limits and destinations together. A run stays inside its project; your domain rules and approvals still apply.</div>
      {view.projects.length > 0 && (
        <Field label="Project">
          <Select aria-label="Project" value={chosen?.id ?? ''} onChange={(e) => choose(e.target.value || null)}>
            <option value="">Choose…</option>
            {view.projects.map((p) => <option key={p.id} value={p.id}>{p.config.name}{p.active ? '' : ' (inactive)'}</option>)}
          </Select>
        </Field>
      )}
      {chosen && !editing && (
        <div className="row end wrap">
          <Button size="sm" onClick={() => setEditing(chosen)}>Edit</Button>
          <Button size="sm" onClick={() => act(async () => { const c = await request({ type: 'projectClone', id: chosen.id, name: `${chosen.config.name.slice(0, 73)} (copy)` }); return request({ type: 'projectSelect', id: c.id }); })}>Clone</Button>
          <Button size="sm" variant="danger" onClick={() => confirm(`Delete "${chosen.config.name}" and its runs? This cannot be undone.`) && act(() => request({ type: 'projectDelete', id: chosen.id }))}>Delete</Button>
        </div>
      )}
      {error && <div className="result-error small" role="alert">{error}</div>}
      {editing && <Editor key={editing === 'new' ? 'new' : editing.id} {...(editing !== 'new' && { project: editing })} onDone={(saved) => (saved ? choose(saved.id) : setEditing(null))} />}
      {chosen?.active && !editing && <RunPlanner key={chosen.id} project={chosen} />}
    </Card>
  );
}
