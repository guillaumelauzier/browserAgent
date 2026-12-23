import { useCallback, useEffect, useState } from 'react';
import type { Comparison } from '../../../qa/retest/compare';
import { OUTCOME_LABELS, type RetestOutcome } from '../../../qa/retest/outcome';
import type { PortfolioRow } from '../../../qa/retest/portfolio';
import type { RetestState } from '../../../qa/retest/RetestService';
import { plural, timeText } from '../../../qa/report/view';
import type { RunSummary } from '../../../qa/store/QaReportStore';
import { request } from '../../api/client';
import { Badge, Button, Card, Field, Select } from '../primitives';
import { errText } from '../research/labels';
import { OutcomeBadge, useAction } from './RetestPanel';

function StopSwitch({ state, onChanged }: { state: RetestState; onChanged: () => Promise<void> }) {
  const { act, busy, note } = useAction();
  const set = (type: 'qaRetestStop' | 'qaRetestAllow') => void act(async () => (await request({ type }), await onChanged()));
  return (
    <div className="stack" data-testid="qa-retest-switch">
      <div>
        {state.stopped ? <Badge tone="danger">Stopped</Badge> : state.running ? <Badge tone="accent">Running</Badge> : <Badge>Not running</Badge>}{' '}
        {state.stopped ? 'No retest can start, by hand or by itself, until you allow it again.' : state.running ? `Build ${state.running.build}, since ${timeText(state.running.startedAt)}.` : state.canRun ? '' : 'Retests cannot be started yet: this version has no test runner.'}
      </div>
      <div className="row">
        {state.stopped ? (
          <Button size="sm" disabled={busy} onClick={() => set('qaRetestAllow')}>
            Allow retests again
          </Button>
        ) : (
          // Never disabled: it must work at any time.
          <Button size="sm" variant="danger" onClick={() => set('qaRetestStop')}>
            Stop all retests
          </Button>
        )}
      </div>
      {note}
    </div>
  );
}

function Compare({ runs, onSaved }: { runs: readonly RunSummary[]; onSaved: () => void }) {
  const [before, setBefore] = useState('');
  const [after, setAfter] = useState('');
  const [view, setView] = useState<Comparison | null>(null);
  const { act, busy, note } = useAction();
  const pick = (label: string, value: string, set: (v: string) => void) => (
    <Field label={label}>
      <Select
        value={value}
        onChange={(e) => {
          set(e.target.value);
          setView(null);
        }}
      >
        <option value="">Choose a run</option>
        {runs.map((r) => (
          <option key={r.id} value={r.id}>
            {timeText(r.startedAt)}, {r.id}
          </option>
        ))}
      </Select>
    </Field>
  );
  return (
    <Card title="Compare two runs">
      <div className="stack small" data-testid="qa-compare">
        <div className="grid-2">
          {pick('Before', before, setBefore)}
          {pick('After', after, setAfter)}
        </div>
        <div className="row">
          <Button size="sm" disabled={busy || !before || !after} onClick={() => void act(async () => setView(await request({ type: 'qaRetestCompare', before, after })))}>
            Compare
          </Button>
          {view && view.rows.length > 0 && (
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const n = await request({ type: 'qaRetestSaveComparison', before, after });
                  onSaved();
                  return n ? `${plural(n, 'result')} saved.` : 'These results were already saved.';
                })
              }
            >
              Save results
            </Button>
          )}
        </div>
        {view && (
          <>
            <table className="audit" aria-label="Comparison">
              <thead>
                <tr>
                  <th scope="col">Finding of the first run</th>
                  <th scope="col">Result</th>
                </tr>
              </thead>
              <tbody>
                {view.rows.map((r) => (
                  <tr key={r.fingerprint}>
                    <td>{r.title}</td>
                    <td>
                      <OutcomeBadge outcome={r.outcome} /> {r.reason} {r.conditions.map((c) => `${c.passes} passed, ${c.failures} failed`).join('; ')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!view.rows.length && <div>The first run has no confirmed or intermittent finding.</div>}
            {view.added.length > 0 && <div>Only in the second run: {view.added.map((a) => a.title).join('; ')}</div>}
          </>
        )}
        {note}
      </div>
    </Card>
  );
}

const outcomes = (r: PortfolioRow): string =>
  [...(Object.entries(r.retests) as [RetestOutcome, number][]).map(([o, n]) => `${OUTCOME_LABELS[o]}: ${n} of ${r.defects}`), ...(r.notRetested ? [`Not retested: ${r.notRetested} of ${r.defects}`] : [])].join('. ');

function Portfolio({ runs, version, onOpen }: { runs: readonly RunSummary[]; version: number; onOpen: (runId: string) => void }) {
  const [rows, setRows] = useState<PortfolioRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    request({ type: 'qaRetestPortfolio' }).then(
      (r) => current && (setRows(r), setError(null)),
      (e: unknown) => current && setError(errText(e)),
    );
    return () => {
      current = false;
    };
  }, [runs, version]);
  return (
    <Card title="Projects">
      <div className="stack small">
        <div>In alphabetical order. The plans differ, so the numbers of two projects cannot be compared with each other.</div>
        {error && (
          <div className="error-text" role="alert">
            {error}
          </div>
        )}
        <ul className="task-list" aria-label="Projects" data-testid="qa-portfolio">
          {rows?.map((r) => (
            <li key={r.projectKey} className="target-box stack">
              <div>
                <strong>{r.name ?? `Project ${r.projectKey.slice(0, 9)}…`}</strong>, run of {timeText(r.startedAt)}, build {r.builds.join(', ')}{' '}
                <Button size="sm" variant="ghost" onClick={() => onOpen(r.runId)}>
                  Open report
                </Button>
              </div>
              <div>
                Tested {r.coverage.tested} of {r.coverage.planned} planned. Blocked {r.coverage.blocked} of {r.coverage.planned}. Not run {r.coverage.notRun} of {r.coverage.planned}. Not supported {r.coverage.unsupported} of {r.coverage.planned}.
              </div>
              <div>
                {plural(r.defects, 'defect')}, {r.blockers} of {r.defects} on a critical path{r.topBlockers.length > 0 && `: ${r.topBlockers.join('; ')}`}
              </div>
              {r.defects > 0 && <div>Since this run. {outcomes(r)}.</div>}
              <div>
                {r.trend
                  ? `Against the run of ${timeText(r.trend.startedAt)} with the same plan and conditions: tested ${r.trend.tested} of ${r.coverage.planned} then, ${r.coverage.tested} of ${r.coverage.planned} now; ${plural(r.trend.defects, 'defect')} then, ${r.defects} now.`
                  : r.comparable
                    ? 'No trend: there is no earlier run with the same plan and conditions.'
                    : 'No trend: the conditions of the run are not recorded, or it has no plan or no single known build.'}
                {r.laterRuns > 0 && ` ${plural(r.laterRuns, 'later run is', 'later runs are')} not used, because ${r.laterRuns === 1 ? 'it' : 'they'} cannot be compared.`}
              </div>
            </li>
          ))}
        </ul>
      </div>
    </Card>
  );
}

/** The part of the QA page that spans runs and projects (#357). */
export function RetestOverview({ runs, state, version, onChanged, onOpen }: { runs: readonly RunSummary[]; state: RetestState | null; version: number; onChanged: () => Promise<void>; onOpen: (runId: string) => void }) {
  return (
    <>
      <Card title="Retests">
        <div className="small">{state && <StopSwitch state={state} onChanged={onChanged} />}</div>
      </Card>
      {runs.length > 0 && <Portfolio runs={runs} version={version} onOpen={onOpen} />}
      {runs.length > 1 && <Compare runs={runs} onSaved={() => void onChanged()} />}
    </>
  );
}

const POLL_MS = 3000;

/** The state of retests; asked again while one is running. `version` goes up when results may have changed. */
export function useRetestState() {
  const [state, setState] = useState<RetestState | null>(null);
  const [version, setVersion] = useState(0);
  const changed = () => setVersion((v) => v + 1);
  const load = useCallback(async () => {
    setState(await request({ type: 'qaRetestState' }));
    changed();
  }, []);
  useEffect(() => void load().catch(() => undefined), [load]);
  const running = state?.running?.id;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void request({ type: 'qaRetestState' }).then(setState, () => undefined), POLL_MS);
    return () => {
      clearInterval(timer);
      changed();
    };
  }, [running]);
  return { state, version, load };
}
