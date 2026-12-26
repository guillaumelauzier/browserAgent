import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { SOURCE_LABELS, retestedBuild } from '../../../qa/retest/history';
import { OUTCOME_LABELS, passesNeeded, type RetestOutcome } from '../../../qa/retest/outcome';
import { PIN_LABELS, type PinName, type RunConditions } from '../../../qa/retest/pins';
import { MAX_CHECKS, MAX_RUNS_PER_DAY, type ProjectInput } from '../../../qa/retest/project';
import type { PlanInput, RetestDetail, RetestPlan, RetestState, StartResult } from '../../../qa/retest/RetestService';
import { PROBLEMS, REPORTABLE, RUNTIME_TEST_VERSION, type Problem } from '../../../qa/retest/runner';
import { plural, timeText } from '../../../qa/report/view';
import { request } from '../../api/client';
import { Badge, Button, Card, Field, Input, Select, type Tone } from '../primitives';
import { errText } from '../research/labels';

/** Only a verified fix is green. */
const TONE: Record<RetestOutcome, Tone> = { fixed: 'success', 'still-failing': 'danger', regression: 'danger', flaky: 'warning', 'changed-baseline': 'warning', 'unable-to-reproduce': 'warning', 'not-verified': 'warning' };
export const OutcomeBadge = ({ outcome }: { outcome: RetestOutcome }) => <Badge tone={TONE[outcome]}>{OUTCOME_LABELS[outcome]}</Badge>;

/** One action at a time, with its message or error. A second click in the same frame does nothing. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);
  const act = async (work: () => Promise<string | void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      setMessage((await work()) || null);
    } catch (e) {
      setError(errText(e));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  const note = (
    <>
      <div role="status">{busy ? 'Working…' : message}</div>
      {error && (
        <div className="error-text" role="alert">
          {error}
        </div>
      )}
    </>
  );
  return { act, busy, note };
}

const Check = ({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) => (
  <label className="row">
    <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
    <span>{children}</span>
  </label>
);

const SHARED = { environment: 'Environment', origin: 'Site address', audienceId: 'Audience or customer profile', audienceVersion: 'Version of the audience', testVersion: 'Test version' } as const;
type Shared = keyof typeof SHARED;
const HINTS: Partial<Record<Shared, string>> = { origin: 'Exactly, for example https://staging.example.com', testVersion: `${RUNTIME_TEST_VERSION} for findings of the runtime checks` };

function SharedFields({ value, onChange }: { value: Record<Shared, string>; onChange: (key: Shared, v: string) => void }) {
  return (
    <div className="grid-2">
      {(Object.keys(SHARED) as Shared[]).map((k) => (
        <Field key={k} label={SHARED[k]} {...(HINTS[k] && { hint: HINTS[k] })}>
          <Input value={value[k]} autoComplete="off" onChange={(e) => onChange(k, e.target.value)} />
        </Field>
      ))}
    </div>
  );
}

function ConditionsForm({ runId, d, onSaved }: { runId: string; d: RetestDetail; onSaved: () => Promise<void> }) {
  const p = d.project;
  const [c, setC] = useState<RunConditions>(d.conditions ?? { environment: p?.environment ?? '', origin: p?.origin ?? '', audienceId: p?.audienceId ?? '', audienceVersion: p?.audienceVersion ?? '', testVersion: p?.testVersion ?? '', locale: '', buildConfirmed: false });
  const { act, busy, note } = useAction();
  return (
    <details className="target-box" open={!d.conditions}>
      <summary>Conditions of this run{!d.conditions && ' (not recorded)'}</summary>
      <form
        className="stack"
        aria-label="Conditions of this run"
        onSubmit={(e) => {
          e.preventDefault();
          void act(async () => {
            await request({ type: 'qaRetestSaveConditions', runId, conditions: c });
            await onSaved();
            return 'Conditions saved.';
          });
        }}
      >
        <div>The report does not say these. Results can be compared only when they are known and equal.</div>
        <SharedFields value={c} onChange={(k, v) => setC({ ...c, [k]: v })} />
        <Field label="Locale" hint="Used where a check recorded none, for example en-GB.">
          <Input value={c.locale} onChange={(e) => setC({ ...c, locale: e.target.value })} />
        </Field>
        <Check checked={c.buildConfirmed} onChange={(v) => setC({ ...c, buildConfirmed: v })}>
          The build in the report was seen on the site itself
        </Check>
        <div className="row">
          <Button type="submit" size="sm" disabled={busy}>
            Save conditions
          </Button>
        </div>
        {note}
      </form>
    </details>
  );
}

function ProjectForm({ runId, d, onSaved }: { runId: string; d: RetestDetail; onSaved: () => Promise<void> }) {
  const [p, setP] = useState<ProjectInput>(d.project ?? { name: '', environment: '', origin: '', audienceId: '', audienceVersion: '', testVersion: '', marker: '', checksPerRun: 10, runsPerDay: 5, everyHours: 0, onBuild: false });
  const { act, busy, note } = useAction();
  const number = (key: 'checksPerRun' | 'runsPerDay' | 'everyHours', label: string, min: number, max: number) => (
    <Field label={label}>
      <Input type="number" min={min} max={max} value={p[key]} onChange={(e) => setP({ ...p, [key]: e.target.valueAsNumber })} />
    </Field>
  );
  return (
    <details className="target-box">
      <summary>Retest setup of this project{!d.project && ' (not set up)'}</summary>
      <form
        className="stack"
        aria-label="Retest setup"
        onSubmit={(e) => {
          e.preventDefault();
          void act(async () => {
            await request({ type: 'qaRetestSaveProject', runId, project: p });
            await onSaved();
            return 'Setup saved.';
          });
        }}
      >
        <Field label="Project name" hint="Only for this panel.">
          <Input value={p.name} onChange={(e) => setP({ ...p, name: e.target.value })} />
        </Field>
        <SharedFields value={p} onChange={(k, v) => setP({ ...p, [k]: v })} />
        <Field label="Meta tag with the build" hint={'The name in <meta name="…" content="build">. A page without it confirms no build.'}>
          <Input value={p.marker} autoComplete="off" onChange={(e) => setP({ ...p, marker: e.target.value })} />
        </Field>
        <div className="grid-2">
          {number('checksPerRun', 'Checks per run', 1, MAX_CHECKS)}
          {number('runsPerDay', 'Runs in 24 hours', 1, MAX_RUNS_PER_DAY)}
          {number('everyHours', 'Look for a new build every … hours (0: off)', 0, 168)}
        </div>
        <Check checked={p.onBuild} onChange={(v) => setP({ ...p, onBuild: v })}>
          A reported build may start a retest
        </Check>
        <div className="row">
          <Button type="submit" size="sm" disabled={busy}>
            Save setup
          </Button>
        </div>
        {note}
      </form>
    </details>
  );
}

const LEFT_OUT = { limit: 'over the limit', unrelated: 'not related', 'not-replayable': 'cannot be replayed' } as const;

const started = (r: StartResult): string => (r.status === 'ignored' ? `Nothing was started. ${r.reason}` : r.status === 'started' ? 'Retest started.' : 'This was already retested. Nothing was started.');

function PlanBox({ runId, d, fingerprint, state, onDone }: { runId: string; d: RetestDetail; fingerprint: string; state: RetestState; onDone: () => Promise<void> }) {
  const [build, setBuild] = useState('');
  const [plan, setPlan] = useState<{ input: PlanInput; plan: RetestPlan } | null>(null);
  const [changesOk, setChangesOk] = useState(false);
  const { act, busy, note } = useAction();
  const show = (all: boolean) =>
    act(async () => {
      const input: PlanInput = { runId, build: build.trim(), ...(!all && { fingerprint }) };
      setChangesOk(false);
      setPlan({ input, plan: await request({ type: 'qaRetestPlan', input }) });
    });
  return (
    <section className="stack" aria-label="Plan a retest">
      {!state.canRun && <div className="banner banner-warning">A retest cannot be started: this version has no test runner. You can see the plan, enter a result yourself or compare two saved runs.</div>}
      <Field label="Build to retest" hint="As the site shows it.">
        <Input
          value={build}
          autoComplete="off"
          onChange={(e) => {
            setBuild(e.target.value);
            setPlan(null);
          }}
        />
      </Field>
      <div className="row">
        <Button size="sm" disabled={busy || !build.trim()} onClick={() => void show(false)}>
          Plan for this finding
        </Button>
        <Button size="sm" disabled={busy || !build.trim()} onClick={() => void show(true)}>
          Plan for all findings
        </Button>
        <Button
          size="sm"
          disabled={busy || !build.trim() || !state.canRun || state.stopped || !d.project?.onBuild}
          onClick={() =>
            void act(async () => {
              const r = await request({ type: 'qaRetestBuild', projectKey: d.projectKey, build: build.trim() });
              await onDone();
              return started(r);
            })
          }
        >
          Report this build
        </Button>
      </div>
      {plan && (
        <div className="stack" data-testid="qa-retest-plan">
          <div>
            Build {plan.plan.build} on {plan.plan.origin} ({plan.plan.environment}). {plural(plan.plan.items.length, 'check')}, shortest path first:
          </div>
          <ol>
            {plan.plan.items.map((i) => (
              <li key={i.id}>
                {i.title}: {i.route}, {i.before.viewport}, {i.before.locale || 'locale not known'}, {i.before.userState}. {i.journey && `Journey ${i.journey.id}, version ${i.journey.version}. `}{plural(i.steps.length, 'step')}, {plural(i.attempts, 'attempt')}.
              </li>
            ))}
          </ol>
          {plan.plan.cut > 0 && <div className="banner banner-warning">{plural(plan.plan.cut, 'condition')} in which it failed did not fit into the limit or cannot be replayed, so it cannot count as fixed.</div>}
          {plan.plan.leftOut.length > 0 && (
            <div>
              Left out: {plan.plan.leftOut.map((l) => `${l.title} (${LEFT_OUT[l.why]}${l.reason ? `: ${l.reason}` : ''})`).join('; ')}
            </div>
          )}
          {plan.plan.round > 0 && <div>Already run on this build: {plan.plan.round}×.</div>}
          {plan.plan.problem && <div className="banner banner-warning">The results could not be compared. {plan.plan.problem}</div>}
          {plan.plan.blocked ? (
            <div className="banner banner-warning">{plan.plan.blocked}</div>
          ) : (
            state.canRun && (
              <div>
                Start opens each page in a new tab in front, once per attempt, watches it for a few seconds and closes it. Keep the tab in front.{' '}
                {plan.plan.items.some((i) => i.journey) ? 'A journey is run from its start to its goal and clears its data; the other checks press nothing.' : 'It presses nothing.'}
              </div>
            )
          )}
          {plan.plan.changes.length > 0 && !plan.plan.blocked && (
            <Check checked={changesOk} onChange={setChangesOk}>
              This retest may change data on {plan.plan.environment}: {plan.plan.changes.join('; ')}
            </Check>
          )}
          <div className="row">
            <Button
              size="sm"
              variant="primary"
              disabled={busy || (plan.plan.changes.length > 0 && !changesOk) || !state.canRun || state.stopped || !!plan.plan.problem || !!plan.plan.blocked}
              onClick={() =>
                void act(async () => {
                  const r = await request({ type: 'qaRetestStart', input: plan.input, digest: plan.plan.digest, ...(changesOk && { confirmChanges: true }) });
                  setPlan(null);
                  await onDone();
                  return started(r);
                })
              }
            >
              Start retest
            </Button>
          </div>
        </div>
      )}
      {note}
    </section>
  );
}

function ResultForm({ runId, finding, onSaved }: { runId: string; finding: RetestDetail['findings'][number]; onSaved: () => Promise<void> }) {
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [build, setBuild] = useState('');
  const [tested, setTested] = useState<string[]>([]);
  const [passes, setPasses] = useState(0);
  const [failures, setFailures] = useState(0);
  const [problem, setProblem] = useState<Problem | ''>('');
  const [buildSeen, setBuildSeen] = useState(false);
  const [differs, setDiffers] = useState<PinName[]>([]);
  const { act, busy, note } = useAction();
  const flip = <T,>(xs: T[], x: T) => (xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x]);
  const pins = (Object.keys(PIN_LABELS) as PinName[]).filter((k) => k !== 'build');
  const needed = passesNeeded(finding.items[0]?.intermittent ?? false);
  return (
    <details className="target-box">
      <summary>Enter a result yourself</summary>
      <form
        className="stack"
        aria-label="Enter a result"
        onSubmit={(e) => {
          e.preventDefault();
          void act(async () => {
            const r = await request({ type: 'qaRetestRecord', runId, fingerprint: finding.fingerprint, requestId, result: { build: build.trim(), tested, passes, failures, buildSeen, differs, ...(problem && { problem }) } });
            setRequestId(crypto.randomUUID());
            await onSaved();
            return `Saved: ${OUTCOME_LABELS[r.outcome]}. ${r.reason}`;
          });
        }}
      >
        <Field label="Tested build">
          <Input value={build} autoComplete="off" onChange={(e) => setBuild(e.target.value)} />
        </Field>
        <Check checked={buildSeen} onChange={setBuildSeen}>
          I saw this build on the site itself
        </Check>
        <fieldset className="target-box">
          <legend>Tested under</legend>
          {finding.items.map((i) => (
            <Check key={i.id} checked={tested.includes(i.id)} onChange={() => setTested(flip(tested, i.id))}>
              {i.route}, {i.before.viewport}, {i.before.locale || 'locale not known'}, {i.before.userState}
            </Check>
          ))}
        </fieldset>
        <fieldset className="target-box">
          <legend>What was different from the run</legend>
          {pins.map((k) => (
            <Check key={k} checked={differs.includes(k)} onChange={() => setDiffers(flip(differs, k))}>
              {PIN_LABELS[k]}
            </Check>
          ))}
        </fieldset>
        <div className="grid-2">
          <Field label="Passed" hint={`Times under each condition. ${needed} are needed to count as fixed.`}>
            <Input type="number" min={0} max={1000} value={passes} onChange={(e) => setPasses(e.target.valueAsNumber)} />
          </Field>
          <Field label="Failed">
            <Input type="number" min={0} max={1000} value={failures} onChange={(e) => setFailures(e.target.valueAsNumber)} />
          </Field>
        </div>
        <Field label="Did something stop the test?">
          <Select value={problem} onChange={(e) => setProblem(e.target.value as Problem | '')}>
            <option value="">No</option>
            {REPORTABLE.map((p) => (
              <option key={p} value={p}>
                {PROBLEMS[p]}
              </option>
            ))}
          </Select>
        </Field>
        <div className="row">
          <Button type="submit" size="sm" disabled={busy}>
            Save result
          </Button>
        </div>
        {note}
      </form>
    </details>
  );
}

/** Retests of the findings of one saved run (#357). */
export function RetestPanel({ runId, state, onChanged }: { runId: string; state: RetestState | null; onChanged: () => void }) {
  const [d, setD] = useState<RetestDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState('');
  const load = useCallback(() => request({ type: 'qaRetestDetail', runId }).then(setD), [runId]);
  // Loaded again when a run ends, because it adds results.
  const running = state?.running?.id;
  useEffect(() => {
    load().catch((e: unknown) => setError(errText(e)));
  }, [load, running]);
  const changed = async () => {
    await load();
    onChanged();
  };
  const finding = d?.findings.find((f) => f.fingerprint === chosen) ?? d?.findings[0];
  return (
    <Card title="Retest">
      <div className="stack small" data-testid="qa-retest">
        {error && (
          <div className="error-text" role="alert">
            {error}
          </div>
        )}
        {d && (
          <>
            <ConditionsForm runId={runId} d={d} onSaved={changed} />
            <ProjectForm runId={runId} d={d} onSaved={changed} />
          </>
        )}
        {d && !finding && <div>This run has no confirmed or intermittent finding to retest.</div>}
        {d && finding && state && (
          <>
            <Field label="Finding">
              <Select value={finding.fingerprint} onChange={(e) => setChosen(e.target.value)}>
                {d.findings.map((f) => (
                  <option key={f.fingerprint} value={f.fingerprint}>
                    {f.title}
                  </option>
                ))}
              </Select>
            </Field>
            <PlanBox key={`plan-${finding.fingerprint}`} runId={runId} d={d} fingerprint={finding.fingerprint} state={state} onDone={changed} />
            <ResultForm key={`result-${finding.fingerprint}`} runId={runId} finding={finding} onSaved={changed} />
            <strong>Results</strong>
            {finding.history.length === 0 && <div>Not retested.</div>}
            <ul data-testid="qa-retest-history">
              {finding.history.map((h) => (
                <li key={h.id}>
                  <OutcomeBadge outcome={h.outcome} /> Build {retestedBuild(h) ?? 'not known'}, {timeText(h.testedAt)}. {h.reason} {SOURCE_LABELS[h.source]}. {h.conditions.map((c) => `${c.passes} passed, ${c.failures} failed`).join('; ')}
                  {h.missingRuns.length > 0 && ` The report it rests on is not saved here any more (${h.missingRuns.join(', ')}).`}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </Card>
  );
}
