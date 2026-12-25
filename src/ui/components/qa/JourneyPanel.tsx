import { useCallback, useEffect, useState } from 'react';
import type { ProjectProfile } from '../../../projects/types';
import type { JourneyProblem } from '../../../qa/journeys/schema';
import type { JourneyReview, JourneyState, JourneySummary } from '../../../qa/journeys/JourneyService';
import { plural } from '../../../qa/report/view';
import type { QaOutcome } from '../../../qa/types';
import { request } from '../../api/client';
import { RunScope } from '../ProjectSettings';
import { Badge, Button, Card, Field, Input, Select, TextArea, Toggle } from '../primitives';
import { useAction } from './RetestPanel';

const POLL_MS = 1_500;
const RESULT: Record<QaOutcome, { label: string; tone: 'success' | 'danger' | 'warning' }> = {
  pass: { label: 'Passed', tone: 'success' },
  fail: { label: 'Failed', tone: 'danger' },
  uncertain: { label: 'To judge', tone: 'warning' },
  untested: { label: 'Not tested', tone: 'warning' },
};
const titleOf = (j: { name: string; version: number }) => `${j.name}, version ${j.version}`;

/** User journeys (#349): save a definition, review one run of it, run it. `onReport` is called when a run has ended. */
export function JourneyPanel({ onReport }: { onReport: (runId?: string) => void }) {
  const [state, setState] = useState<JourneyState | null>(null);
  const [projects, setProjects] = useState<ProjectProfile[]>([]);
  const [projectId, setProjectId] = useState('');
  const [key, setKey] = useState('');
  const [environmentId, setEnvironmentId] = useState('');
  const [address, setAddress] = useState('');
  const [json, setJson] = useState('');
  const [problems, setProblems] = useState<JourneyProblem[]>([]);
  const [review, setReview] = useState<JourneyReview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const { act, busy, note } = useAction();

  const load = useCallback(async () => {
    const [s, l] = await Promise.all([request({ type: 'qaJourneyState' }), request({ type: 'projectList' })]);
    const active = l.projects.filter((p) => p.active);
    setState(s);
    setProjects(active);
    setProjectId((id) => (active.some((p) => p.id === id) ? id : ((active.find((p) => p.id === l.selectedId) ?? active[0])?.id ?? '')));
  }, []);
  useEffect(() => void load().catch(() => undefined), [load]);
  const running = state?.running?.startedAt;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void request({ type: 'qaJourneyState' }).then(setState, () => undefined), POLL_MS);
    return () => {
      clearInterval(timer);
      onReport();
    };
    // `onReport` only reloads the list; a new one is no reason to restart.
  }, [running]);

  const project = projects.find((p) => p.id === projectId);
  const environment = project?.config.environments.find((e) => e.id === environmentId) ?? project?.config.environments[0];
  const journeys = state?.journeys.filter((j) => j.projectId === projectId) ?? [];
  const chosen = journeys.find((j) => j.key === key) ?? journeys[0];
  /** Any change makes the shown plan stale, so it is taken away. */
  const change = (set: () => void) => {
    set();
    setReview(null);
    setConfirmed(false);
  };

  const save = () =>
    act(async () => {
      setProblems([]);
      const r = await request({ type: 'qaJourneySave', projectId, json });
      if (!r.ok) return setProblems(r.problems);
      change(() => setKey(r.key));
      setJson('');
      await load();
      return r.added ? 'Journey saved.' : 'This journey was already saved.';
    });
  const remove = (j: JourneySummary) =>
    act(async () => {
      if (!confirm(`Delete "${titleOf(j)}"? Findings of this version cannot be retested by the extension without it.`)) return;
      await request({ type: 'qaJourneyRemove', key: j.key });
      setReview(null);
      await load();
      return 'Journey deleted.';
    });
  const show = () =>
    act(async () => {
      setConfirmed(false);
      setReview(await request({ type: 'qaJourneyReview', input: { key: chosen!.key, environmentId: environment!.id, baseUrl: address.trim() || environment!.sites[0]!.origin } }));
    });
  const start = (r: JourneyReview) =>
    act(async () => {
      setState(await request({ type: 'qaJourneyStart', planId: r.preview.plan.id, digest: r.preview.plan.digest, confirmChanges: confirmed }));
      setReview(null);
    });

  const last = state?.last;
  return (
    <Card title="User journeys">
      <div className="stack" data-testid="qa-journeys">
        {state?.running && (
          <div className="row wrap" role="status">
            <Badge tone="accent">Running</Badge> {titleOf(state.running)}
            {/* Its own request, not `act`: it must work while something else is waiting. */}
            <Button size="sm" variant="danger" onClick={() => void request({ type: 'qaJourneyCancel' }).then(setState, () => undefined)}>
              Cancel the journey
            </Button>
          </div>
        )}
        {last && (
          <div className="stack" data-testid="qa-journey-last" role="status">
            <div>
              <Badge tone={RESULT[last.outcome].tone}>{RESULT[last.outcome].label}</Badge> {titleOf(last)}
            </div>
            <div className="small">{last.summary}</div>
            {last.teardown && <div className="banner banner-warning">{last.teardown}</div>}
            {last.report.saved ? (
              <div className="row">
                <Button size="sm" onClick={() => last.report.saved && onReport(last.report.runId)}>
                  Open the report
                </Button>
              </div>
            ) : (
              <div className="small">No report: {last.report.reason}</div>
            )}
          </div>
        )}
        {state && projects.length === 0 && <div className="small">A journey needs an active project that says which sites it may open. Create one in Settings.</div>}
        {project && environment && (
          <>
            <Field label="Project of the journey">
              <Select value={projectId} onChange={(e) => change(() => (setProjectId(e.target.value), setKey(''), setEnvironmentId(''), setAddress('')))}>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.config.name}
                  </option>
                ))}
              </Select>
            </Field>
            {chosen ? (
              <>
                <Field label="Journey">
                  <Select value={chosen.key} onChange={(e) => change(() => setKey(e.target.value))}>
                    {journeys.map((j) => (
                      <option key={j.key} value={j.key}>
                        {titleOf(j)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <details className="small">
                  <summary>
                    {plural(chosen.steps.length, 'step')}. Goal: {chosen.goal}
                  </summary>
                  <ol>
                    {chosen.steps.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ol>
                </details>
                <div className="grid-2">
                  <Field label="Environment of the journey">
                    <Select value={environment.id} onChange={(e) => change(() => (setEnvironmentId(e.target.value), setAddress('')))}>
                      {project.config.environments.map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field label="Address of the site">
                    <Input value={address} placeholder={environment.sites[0]?.origin} onChange={(e) => change(() => setAddress(e.target.value))} />
                  </Field>
                </div>
                <div className="row wrap">
                  <Button size="sm" variant="primary" disabled={busy || !!state?.running} onClick={() => void show()}>
                    Review this journey
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy || state?.running?.key === chosen.key} onClick={() => void remove(chosen)}>
                    Delete this journey
                  </Button>
                </div>
              </>
            ) : (
              <div className="small">No journey is saved for this project.</div>
            )}
            {review && (
              <div className="memory-record" data-testid="qa-journey-review">
                <strong>
                  {titleOf(review.journey)} on {review.preview.environment.label}
                </strong>
                <RunScope p={review.preview} />
                {review.notes.map((n) => (
                  <div key={n} className="small">
                    {n}
                  </div>
                ))}
                <div className="small">It runs in a new tab, which is closed at the end. Then a report is saved on this page; the last 20 are kept.</div>
                {review.journey.changesData && (
                  <Toggle checked={confirmed} onChange={setConfirmed} label={`This journey may change data on ${review.preview.environment.label}`} description="Sensitive actions still ask for approval one by one." />
                )}
                <div className="row end">
                  <Button size="sm" variant="primary" disabled={busy || (review.journey.changesData && !confirmed)} onClick={() => void start(review)}>
                    Run the journey
                  </Button>
                </div>
              </div>
            )}
            <details>
              <summary>Add a journey</summary>
              <div className="stack">
                <Field label="Definition (JSON)" hint="Use test data only. A saved version never changes: raise its version number for every change.">
                  <TextArea rows={6} value={json} onChange={(e) => setJson(e.target.value)} />
                </Field>
                {problems.length > 0 && (
                  <ul className="error-text small" role="alert">
                    {problems.map((p, i) => (
                      <li key={i}>
                        {p.path && `${p.path}: `}
                        {p.message}
                      </li>
                    ))}
                  </ul>
                )}
                <div className="row end">
                  <Button size="sm" disabled={busy || !json.trim()} onClick={() => void save()}>
                    Save the journey
                  </Button>
                </div>
              </div>
            </details>
          </>
        )}
        {note}
      </div>
    </Card>
  );
}
