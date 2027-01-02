import { useCallback, useEffect, useRef, useState } from 'react';
import type { CapabilityId, CapabilityOverview, CapabilityReview, CapabilityRunView } from '../../../capabilities/types';
import type { ProjectProfile } from '../../../projects/types';
import { request, subscribe } from '../../api/client';
import { useBackground } from '../../hooks/useBackground';
import { RunScope } from '../ProjectSettings';
import { Button, Card, Field, Input, Select, TextArea, Toggle } from '../primitives';
import { isOver, openPages, RunView } from './RunView';
import { JobOptions, jobFormOf, jobSettings, NO_JOB, type JobForm } from './JobOptions';
import { NO_PICTURES, PictureOptions, pictureFormOf, pictureSettings, type PictureForm } from './PictureOptions';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);

interface Form { capability: CapabilityId; projectId: string; environmentId: string; roleId: string; pages: string; seconds: string; pictureSeconds: string; audience: string; contentProfile: string; icpId: string; icpLocale: string; icpStage: string; maxPages: string; maxDepth: string; critical: string; changed: string; background: boolean; shots: PictureForm; job: JobForm }
const EMPTY: Form = { capability: 'quick_smoke', projectId: '', environmentId: '', roleId: '', pages: '', seconds: '3', pictureSeconds: '', audience: '', contentProfile: '', icpId: '', icpLocale: 'en', icpStage: 'exploring', maxPages: '50', maxDepth: '4', critical: '', changed: '', background: false, shots: NO_PICTURES, job: NO_JOB };

/** Start a run without writing JSON (#370). The background resolves the scope and decides; this is a form and a view. */
export function RunPanel() {
  const { activeTab, setPage } = useBackground();
  const [view, setView] = useState<CapabilityOverview | null>(null);
  const [projects, setProjects] = useState<ProjectProfile[]>([]);
  const [form, setForm] = useState<Form>(EMPTY);
  const [goal, setGoal] = useState('');
  const [notes, setNotes] = useState<string[]>([]);
  const [review, setReview] = useState<CapabilityReview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const reviewRef = useRef<HTMLDivElement>(null);
  /** Raised by every edit: an answer to an older form is dropped. */
  const edition = useRef(0);

  const project = projects.find((p) => p.id === form.projectId);
  const environment = project?.config.environments.find((e) => e.id === form.environmentId) ?? project?.config.environments[0];

  /** Any change makes the shown plan stale, so it is taken away. */
  const change = (patch: Partial<Form>) => {
    edition.current++;
    setReview(null);
    setForm((f) => ({ ...f, ...patch }));
  };
  const setupOf = useCallback((o: CapabilityOverview | null, projectId: string, capability: CapabilityId): Partial<Form> => {
    const s = o?.saved.find((x) => x.projectId === projectId && x.capability === capability);
    const settings = (s?.settings ?? {}) as { watchSeconds?: number; pictureSeconds?: number; audience?: string; contentProfile?: unknown; contentIcp?: { id: string; locale: string; stage: string }; maxPages?: number; maxDepth?: number; critical?: string[]; background?: boolean };
    return { projectId, capability, environmentId: s?.environmentId ?? '', roleId: s?.roleId ?? '', pages: s?.startUrls.join('\n') ?? '', seconds: String(settings.watchSeconds ?? 3), pictureSeconds: String(settings.pictureSeconds ?? ''), audience: settings.audience ?? '', maxPages: String(settings.maxPages ?? 50), maxDepth: String(settings.maxDepth ?? 4), critical: settings.critical?.join('\n') ?? '', changed: '', background: settings.background === true, shots: pictureFormOf(settings), job: jobFormOf(settings),
      contentProfile: settings.contentProfile ? JSON.stringify(settings.contentProfile, null, 2) : '', icpId: settings.contentIcp?.id ?? '', icpLocale: settings.contentIcp?.locale ?? 'en', icpStage: settings.contentIcp?.stage ?? 'exploring' };
  }, []);

  const showRun = useCallback((run: CapabilityRunView) => setView((o) => o && { ...o, runs: [run, ...o.runs.filter((r) => r.planId !== run.planId)].sort((a, b) => b.startedAt - a.startedAt) }), []);
  const load = useCallback(async () => {
    const [o, l] = await Promise.all([request({ type: 'capabilityOverview' }), request({ type: 'projectList' })]);
    const active = l.projects.filter((p) => p.active);
    setView(o);
    setProjects(active);
    setForm((f) => {
      if (active.some((p) => p.id === f.projectId)) return f;
      const first = active.find((p) => p.id === l.selectedId) ?? active[0];
      return first ? { ...f, ...setupOf(o, first.id, f.capability) } : f;
    });
  }, [setupOf]);
  useEffect(() => {
    const refresh = () => void load().catch((e: unknown) => setError(errText(e)));
    refresh();
    return subscribe((e) => e.type === 'capabilityRun' && showRun(e.run), refresh);
  }, [load, showRun]);
  useEffect(() => reviewRef.current?.focus(), [review]);

  const act = async (work: () => Promise<void>) => {
    setError('');
    setBusy(true);
    try {
      await work();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const readGoal = () => act(async () => {
    const at = edition.current;
    const g = await request({ type: 'capabilityGoal', text: goal });
    if (at !== edition.current) return;
    setNotes(g.notes);
    // Pages named in the goal belong to the first project that has their site; the review checks it.
    const origin = g.startUrls[0] && new URL(g.startUrls[0]).origin;
    const owner = origin ? projects.find((p) => p.config.environments.some((e) => e.sites.some((s) => s.origin === origin))) : undefined;
    const projectId = g.projectId ?? owner?.id ?? form.projectId;
    const environmentId = g.environmentId ?? owner?.config.environments.find((e) => e.sites.some((s) => s.origin === origin))?.id;
    const capability = g.capability ?? form.capability;
    change({ ...setupOf(view, projectId, capability), ...(environmentId !== undefined && { environmentId }), ...(g.startUrls.length && { pages: g.startUrls.join('\n') }), ...(g.audience && { audience: g.audience }) });
  });
  const reviewWith = (f: Form) => act(async () => {
    const p = projects.find((x) => x.id === f.projectId);
    const env = p?.config.environments.find((e) => e.id === f.environmentId) ?? p?.config.environments[0];
    if (!p || !env) throw new Error('Choose a project first.');
    const at = edition.current;
    const records = view?.capabilities.find((c) => c.id === f.capability)?.records;
    const pages = records ? [] : lines(f.pages);
    let content = {};
    if (f.capability === 'ux_audit') {
      if (f.icpId) {
        const icp = p.config.icp.find((r) => r.id === f.icpId);
        if (!icp) throw new Error('Choose an ICP linked to this project.');
        content = { contentIcp: { ...icp, locale: f.icpLocale, stage: f.icpStage } };
      } else if (f.contentProfile.trim()) {
        try { content = { contentProfile: JSON.parse(f.contentProfile) }; }
        catch { throw new Error('Enter a valid JSON content profile.'); }
      }
    }
    const r = await request({
      type: 'capabilityReview', capability: f.capability, projectId: p.id, environmentId: env.id, ...(f.roleId && !records && { roleId: f.roleId }), startUrls: pages.length ? pages : [`${env.sites[0]!.origin}/`],
      settings: f.capability === 'job_shortlist' ? jobSettings(f.job) : records ? {} : f.capability === 'site_map' ? { maxPages: Number(f.maxPages), maxDepth: Number(f.maxDepth), critical: lines(f.critical), changed: lines(f.changed) } : { watchSeconds: Number(f.seconds), ...(f.pictureSeconds.trim() && !f.background && { pictureSeconds: Number(f.pictureSeconds) }), ...(f.audience.trim() && { audience: f.audience.trim() }), ...(f.background && { background: true }), ...(f.capability === 'ux_audit' && pictureSettings(f.shots)), ...content },
    });
    if (at === edition.current) setReview(r);
  });
  const start = (r: CapabilityReview, tabId: number | undefined) => act(async () => {
    showRun(await request({ type: 'capabilityStart', planId: r.preview.plan.id, digest: r.preview.plan.digest, ...(tabId !== undefined && { tabId }) }));
    setReview(null);
  });
  const again = (run: CapabilityRunView) => {
    const next: Form = { ...form, ...(setupOf(view, run.projectId, run.capability)), environmentId: run.environmentId, roleId: run.roleId ?? '', ...(run.capability !== 'site_map' && { pages: openPages(run).join('\n') }) };
    change(next);
    void reviewWith(next);
  };

  const chosen = view?.capabilities.find((c) => c.id === form.capability);
  const usable = chosen?.availability.ok === true;
  const mapping = form.capability === 'site_map';
  const records = chosen?.records === true;
  const tab = activeTab.tab;
  // Any edit takes the review away, so the form says how the shown plan runs.
  const background = form.background && !mapping;
  const current = view?.runs.filter((r) => !isOver(r)) ?? [];
  const past = view?.runs.filter(isOver) ?? [];
  return (
    <Card title="Run a check">
      {view && projects.length === 0 && (
        <div className="row wrap">
          <span className="small">A run needs a project that says which sites it may open.</span>
          <Button size="sm" onClick={() => setPage('settings')}>Create a project in Settings</Button>
        </div>
      )}
      {current.map((r) => <RunView key={r.planId} run={r} onChange={showRun} onError={setError} onAgain={again} onOpen={setPage} />)}
      {projects.length > 0 && view && (
        <>
          <form className="run-form" onSubmit={(e) => { e.preventDefault(); void readGoal(); }}>
            <Field label="Goal" hint="In English, for example: Quick check of this site for first-time buyers. It only fills in the form below.">
              <Input value={goal} maxLength={500} onChange={(e) => setGoal(e.target.value)} />
            </Field>
            <div className="row end"><Button size="sm" type="submit" disabled={busy || !goal.trim()}>Fill in the form</Button></div>
          </form>
          {notes.length > 0 && <ul className="small" role="status" data-testid="goal-notes">{notes.map((n) => <li key={n}>{n}</li>)}</ul>}
          <form className="run-form" onSubmit={(e) => { e.preventDefault(); void reviewWith(form); }}>
            <div className="grid-2">
              <Field label="Kind of run">
                <Select value={form.capability} onChange={(e) => change(setupOf(view, form.projectId, e.target.value as CapabilityId))}>
                  {view.capabilities.map((c) => <option key={c.id} value={c.id}>{c.label}{c.availability.ok ? '' : ' (unavailable)'}</option>)}
                </Select>
              </Field>
              <Field label="Project for this run">
                <Select value={form.projectId} onChange={(e) => change(setupOf(view, e.target.value, form.capability))}>
                  {projects.map((p) => <option key={p.id} value={p.id}>{p.config.name}</option>)}
                </Select>
              </Field>
            </div>
            {chosen && !chosen.availability.ok && <div className="small" role="status">{chosen.label}: {chosen.availability.message}</div>}
            {usable && project && environment && (
              <>
                <div className="small muted">{chosen!.description}</div>
                <div className="grid-2">
                  <Field label="Environment">
                    <Select value={environment.id} onChange={(e) => change({ environmentId: e.target.value })}>
                      {project.config.environments.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
                    </Select>
                  </Field>
                  {records ? null : mapping ? <Field label="Pages to open, at most"><Input type="number" min={1} max={200} value={form.maxPages} onChange={(e) => change({ maxPages: e.target.value })} /></Field>
                    : <Field label="Seconds per page"><Input type="number" min={1} max={15} value={form.seconds} onChange={(e) => change({ seconds: e.target.value })} /></Field>}
                </div>
                {!records && (project.config.roles.length > 0 || form.roleId) && (
                  <Field label="Test role" hint="With a role, the run stops when another account is signed in. Set up in Settings, Projects.">
                    <Select value={form.roleId} onChange={(e) => change({ roleId: e.target.value })}>
                      <option value="">None</option>
                      {form.roleId && !project.config.roles.some((r) => r.id === form.roleId) && <option value={form.roleId}>{form.roleId} (removed)</option>}
                      {project.config.roles.map((r) => <option key={r.id} value={r.id}>{r.label}{r.signedIn ? '' : ' (account not checked)'}</option>)}
                    </Select>
                  </Field>
                )}
                {!records && <Field label={mapping ? 'Start pages' : 'Pages to check'} hint={`One address per line. Empty: ${environment.sites[0]!.origin}/`}><TextArea rows={2} value={form.pages} onChange={(e) => change({ pages: e.target.value })} /></Field>}
                {form.capability === 'job_shortlist' && <JobOptions value={form.job} onChange={(p) => change({ job: { ...form.job, ...p } })} />}
                {records ? null : mapping ? (
                  <>
                    <Field label="Links from a start page, at most"><Input type="number" min={0} max={10} value={form.maxDepth} onChange={(e) => change({ maxDepth: e.target.value })} /></Field>
                    <Field label="Critical routes" hint="One per line, for example /pricing or /products/*. Opened first."><TextArea rows={2} value={form.critical} onChange={(e) => change({ critical: e.target.value })} /></Field>
                    <Field label="Only changed routes" hint="One per line. Opens these again and keeps the rest of the last map. Empty: the whole site."><TextArea rows={2} value={form.changed} onChange={(e) => change({ changed: e.target.value })} /></Field>
                  </>
                ) : (
                  <>
                    <Toggle checked={form.background} onChange={(on) => change({ background: on, ...(on && { shots: { ...form.shots, pictures: false } }) })} label="Check several pages at once, in background tabs" description="Faster for many pages, and your tab stays as it is. Fonts, videos and images that load only when visible may not be checked." />
                    {!form.background && <Field label="A picture may take, in seconds" hint="Empty: pictures are not timed. A slower page is loaded up to 3 times, to be sure."><Input type="number" min={0.1} max={15} step={0.1} value={form.pictureSeconds} onChange={(e) => change({ pictureSeconds: e.target.value })} /></Field>}
                    {/* Chrome only takes a picture of the tab in front. */}
                    {form.capability === 'ux_audit' && <PictureOptions value={form.shots} onChange={(p) => change({ shots: { ...form.shots, ...p }, ...(p.pictures && { background: false }) })} />}
                    <Field label="Audience" hint="Only a label on the findings."><Input value={form.audience} maxLength={80} onChange={(e) => change({ audience: e.target.value })} /></Field>
                    {form.capability === 'ux_audit' && <details>
                      <summary>Content relevance</summary>
                      {!!project.config.icp.length && <Field label="Project ICP"><Select value={form.icpId} onChange={(e) => change({ icpId: e.target.value })}>
                        <option value="">Use a custom profile</option>
                        {project.config.icp.map(({ id }) => <option key={id} value={id}>{id}</option>)}
                      </Select></Field>}
                      {form.icpId ? <>
                        <Field label="Audience locale"><Input value={form.icpLocale} onChange={(e) => change({ icpLocale: e.target.value })} /></Field>
                        <Field label="Journey stage"><Select value={form.icpStage} onChange={(e) => change({ icpStage: e.target.value })}>
                          <option value="exploring">Exploring</option><option value="comparing">Comparing</option><option value="ready">Ready to act</option>
                        </Select></Field>
                      </> : <Field label="Content profile JSON" hint="Leave blank to skip the English content review."><TextArea rows={4} value={form.contentProfile} onChange={(e) => change({ contentProfile: e.target.value })} /></Field>}
                    </details>}
                  </>
                )}
              </>
            )}
            <div className="row end"><Button size="sm" type="submit" disabled={busy || !usable || !project}>Review the plan</Button></div>
          </form>
        </>
      )}
      {error && <div className="result-error small" role="alert">{error}</div>}
      {review && (
        <div className="memory-record" data-testid="capability-review" ref={reviewRef} tabIndex={-1} aria-label="Plan to approve">
          <strong>{review.preview.projectName}: {review.preview.environment.label} ({review.preview.environment.kind})</strong>
          <ul className="small">
            {review.source && <li>Works on: {review.source}</li>}
            {review.plan.steps.map((s) => <li key={s}>{s}</li>)}
            <li>Kept on this device: {review.plan.localDrafts.join(', ')}</li>
            <li>Sent or published: {review.plan.externalWrites.join(', ') || 'nothing'}</li>
          </ul>
          {/* Pages, limits and roles say nothing about a run that opens no page. */}
          {review.source === undefined && <RunScope p={review.preview} />}
          {review.source === undefined && <div className="small">{background ? 'Runs in background tabs of its own.' : `Runs in the active tab: ${tab?.title || tab?.url || 'none'}. Keep it in front, or parts of the page cannot be checked.`}</div>}
          <div className="row end">
            <Button size="sm" variant="primary" disabled={busy || (review.source === undefined && tab?.id === undefined)} onClick={() => void start(review, review.source === undefined ? tab?.id : undefined)}>{review.source !== undefined ? 'Approve and start' : background ? 'Approve and start in background tabs' : 'Approve and start in the active tab'}</Button>
          </div>
        </div>
      )}
      {past[0] && <RunView key={past[0].planId} run={past[0]} onChange={showRun} onError={setError} onAgain={again} onOpen={setPage} />}
      {past.length > 1 && (
        <details>
          <summary>Earlier runs ({past.length - 1})</summary>
          {past.slice(1).map((r) => <RunView key={r.planId} run={r} onChange={showRun} onError={setError} onAgain={again} onOpen={setPage} />)}
        </details>
      )}
    </Card>
  );
}
