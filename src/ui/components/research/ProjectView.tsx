import { useCallback, useEffect, useState } from 'react';
import type { ResearchProjectView, ResearchRun, ResearchSessionView } from '../../../research/types';
import { request } from '../../api/client';
import { useBackground } from '../../hooks/useBackground';
import { Badge, Button, Card, Field, Input } from '../primitives';
import { ApprovalPanel } from './ApprovalPanel';
import { AssignmentCard } from './AssignmentCard';
import { Markdown } from '../Markdown';
import { ConfirmedExportButton } from '../ExportWarning';
import { PublishPanel } from './PublishPanel';
import { SourcesPanel } from './SourcesPanel';
import { PROJECT_LABEL, PROJECT_TONE, download, errText, fileName } from './labels';
import { formatDuration } from '../../../research/limits';

function Budget({ view, onError }: { view: ResearchProjectView; onError: (m: string) => void }) {
  const { project: p, usage } = view;
  const [editing, setEditing] = useState(false);
  const [req, setReq] = useState(String(p.budget?.maxRequests ?? ''));
  const [tok, setTok] = useState(String(p.budget?.maxTokens ?? ''));
  const tokens = usage.total.promptTokens + usage.total.completionTokens;
  const editable = p.status !== 'completed' && p.status !== 'stopped';
  const save = async () => {
    try {
      await request({ type: 'researchProjectSetBudget', id: p.id, budget: { ...(req.trim() && { maxRequests: Number(req) }), ...(tok.trim() && { maxTokens: Number(tok) }) } });
      setEditing(false);
    } catch (e) {
      onError(errText(e));
    }
  };
  return (
    <div className="usage" data-testid="research-usage">
      <div className="row between">
        <span>
          API requests: <strong>{usage.total.requests}</strong>
          {p.budget?.maxRequests !== undefined && ` of ${p.budget.maxRequests}`} · Tokens: <strong>{tokens}</strong>
          {p.budget?.maxTokens !== undefined && ` of ${p.budget.maxTokens}`}
          {usage.total.unreported > 0 && <span className="muted"> · {usage.total.unreported} answer(s) without usage</span>}
        </span>
        {editable && !editing && (
          <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
            Change budget
          </Button>
        )}
      </div>
      {editing && (
        <div className="row">
          <Field label="Max API requests">
            <Input inputMode="numeric" value={req} onChange={(e) => setReq(e.target.value)} aria-label="Budget requests" />
          </Field>
          <Field label="Max tokens">
            <Input inputMode="numeric" value={tok} onChange={(e) => setTok(e.target.value)} aria-label="Budget tokens" />
          </Field>
          <Button size="sm" variant="primary" onClick={() => void save()}>
            Save
          </Button>
        </div>
      )}
    </div>
  );
}

/** The round deadline (#6): shown, and changed or cleared while the project is not finished. */
function RoundDeadline({ view, onError }: { view: ResearchProjectView; onError: (m: string) => void }) {
  const { project: p } = view;
  const [editing, setEditing] = useState(false);
  const [min, setMin] = useState(p.roundDeadlineMs ? String(p.roundDeadlineMs / 60_000) : '');
  const editable = p.status !== 'completed' && p.status !== 'stopped' && p.status !== 'failed';
  const save = async () => {
    try {
      await request({ type: 'researchProjectSetRoundDeadline', id: p.id, roundDeadlineMs: min.trim() ? Math.round(Number(min) * 60_000) : null });
      setEditing(false);
    } catch (e) {
      onError(errText(e));
    }
  };
  return (
    <div className="usage" data-testid="research-round-deadline">
      <div className="row between">
        <span>
          Round deadline: <strong>{p.roundDeadlineMs ? formatDuration(p.roundDeadlineMs) : 'none'}</strong>
          {p.roundDeadlineMs ? <span className="muted"> · time paused is not counted</span> : null}
        </span>
        {editable && !editing && (
          <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
            Change deadline
          </Button>
        )}
      </div>
      {editing && (
        <div className="row">
          <Field label="Round deadline (min)" hint="Empty for none. Applies to the current round too, counted from its approval.">
            <Input inputMode="numeric" value={min} onChange={(e) => setMin(e.target.value)} aria-label="Change round deadline in minutes" />
          </Field>
          <Button size="sm" variant="primary" onClick={() => void save()}>
            Save deadline
          </Button>
        </div>
      )}
    </div>
  );
}

/** A research project: status, controls, budget, every round, and the report. */
export function ProjectView({ id, onDeleted }: { id: string; onDeleted: () => void }) {
  const { researchRev, refreshResearch } = useBackground();
  const [view, setView] = useState<ResearchProjectView | null>(null);
  const [sessions, setSessions] = useState<ResearchSessionView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [plain, setPlain] = useState(false);

  const load = useCallback(() => {
    request({ type: 'researchProjectGet', id }).then(setView).catch((e: unknown) => setError(errText(e)));
  }, [id]);
  useEffect(load, [load, researchRev]);
  useEffect(() => {
    request({ type: 'researchSessionsList' }).then(setSessions).catch(() => undefined);
  }, [researchRev]);

  if (!view) return <Card>{error ?? 'Loading…'}</Card>;
  const { project: p, runs, assignments, responses, artifacts } = view;
  const names: Record<string, string> = { ...Object.fromEntries(sessions.map((s) => [s.id, s.name])), ...p.sessionNames };
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const answers = new Map(responses.map((r) => [r.id, r]));
  const driven = p.status === 'running' || p.status === 'awaiting_user';
  const finished = p.status === 'completed' || p.status === 'stopped' || p.status === 'failed';
  const currentRun = runs.find((r) => r.id === p.currentRunId);

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
      load();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const hasAnswers = assignments.some((a) => a.kind !== 'coordinate' && a.responseId);
  const downloadLog = () =>
    void act(async () => {
      const { markdown } = await request({ type: 'researchReportBuild', projectId: p.id });
      download(fileName(`${p.title} research log`), markdown);
    });

  const runTitle = (r: ResearchRun) => (r.final ? 'Final report' : `Round ${r.round}`);

  return (
    <>
      <Card
        title={p.title}
        actions={
          <>
            {p.archivedAt && <Badge>Archived</Badge>}
            <Badge tone={PROJECT_TONE[p.status]}>{PROJECT_LABEL[p.status]}</Badge>
          </>
        }
      >
        <div data-testid="research-project">
          <details>
            <summary className="small muted">Research question</summary>
            <div className="prompt">{p.question}</div>
          </details>
          <div className="small muted">
            Coordinator: {names[p.coordinatorId]} · Researchers: {p.researcherIds.map((r) => names[r]).join(', ')} ·{p.requiredResearcherIds?.length ? ` Required each round: ${p.requiredResearcherIds.map((r) => names[r]).join(', ')} ·` : ''} Up to {p.maxRounds} round(s){p.autoDispatch ? ' · sent without asking' : ''}
          </div>
          <Budget view={view} onError={setError} />
          <RoundDeadline view={view} onError={setError} />
          {p.blockedReason && <div className="banner banner-warning" role="status">{p.blockedReason}</div>}
          {currentRun?.status === 'coordinating' && currentRun.error && driven && (
            <div className="banner banner-warning">
              <span>The coordinator's reply could not be used: {currentRun.error}</span>
              <Button size="sm" disabled={busy} onClick={() => void act(() => request({ type: 'researchCoordinatorRetry', projectId: p.id }))}>
                Ask again
              </Button>
            </div>
          )}
          {error && <div className="result-error small" role="alert">{error}</div>}
          <div className="row end wrap">
            {p.status === 'draft' && (
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void act(() => request({ type: 'researchProjectStart', id: p.id }))}>
                Start research
              </Button>
            )}
            {driven && (
              <Button size="sm" disabled={busy} onClick={() => void act(() => request({ type: 'researchProjectPause', id: p.id }))}>
                Pause
              </Button>
            )}
            {p.status === 'paused' && (
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void act(() => request({ type: 'researchProjectResume', id: p.id }))}>
                Resume
              </Button>
            )}
            {(driven || p.status === 'paused') && (
              <Button
                size="sm"
                variant="danger"
                disabled={busy}
                onClick={() => confirm('Stop this research project? Answers still on their way are recorded as unknown, and nothing more is sent.') && void act(() => request({ type: 'researchProjectStop', id: p.id }))}
              >
                Stop
              </Button>
            )}
            {hasAnswers && (
              <ConfirmedExportButton variant="ghost" disabled={busy} onExport={downloadLog}>
                Download research log
              </ConfirmedExportButton>
            )}
            {finished && (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await request({ type: 'researchProjectArchive', id: p.id, archived: !p.archivedAt });
                    refreshResearch();
                  })
                }
              >
                {p.archivedAt ? 'Unarchive' : 'Archive'}
              </Button>
            )}
            {!driven && (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  confirm(`Delete "${p.title}" and everything recorded for it?`) &&
                  void act(async () => {
                    await request({ type: 'researchProjectDelete', id: p.id });
                    onDeleted();
                  })
                }
              >
                Delete
              </Button>
            )}
          </div>
        </div>
      </Card>

      {artifacts.map((a) => (
        <Card
          key={a.id}
          title="Report"
          actions={
            <>
              <Button size="sm" variant="ghost" aria-pressed={plain} onClick={() => setPlain(!plain)}>
                {plain ? 'Formatted' : 'Plain text'}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void navigator.clipboard.writeText(a.markdown)}>
                Copy
              </Button>
              <ConfirmedExportButton variant="ghost" onExport={() => download(fileName(a.title), a.markdown)}>
                Download .md
              </ConfirmedExportButton>
            </>
          }
        >
          {plain ? <pre className="answer report" data-testid="research-report">{a.markdown}</pre> : <Markdown text={a.markdown} testId="research-report" />}
          <PublishPanel artifact={a} />
        </Card>
      ))}

      {hasAnswers && <SourcesPanel projectId={p.id} rev={researchRev + responses.length} />}

      {[...runs].reverse().map((r) => {
        const mine = assignments.filter((a) => a.runId === r.id);
        const turns = mine.filter((a) => a.kind === 'coordinate');
        const research = mine.filter((a) => a.kind !== 'coordinate').sort((x, y) => (x.order ?? 0) - (y.order ?? 0));
        return (
          <Card key={r.id} title={runTitle(r)} actions={<span className="muted small">{r.status.replace('_', ' ')}</span>}>
            <div className="assignments" data-testid="research-round">
              {turns.map((a) => (
                <AssignmentCard key={a.id} assignment={a} response={a.responseId ? answers.get(a.responseId) : undefined} label={names[a.sessionId] ?? 'Coordinator'} session={byId.get(a.sessionId)} projectStatus={p.status} onError={setError} />
              ))}
              {r.status === 'awaiting_approval' && driven ? (
                <ApprovalPanel projectId={p.id} run={r} assignments={research} names={names} onError={setError} />
              ) : (
                <>
                  {r.delegation?.warnings.length ? <div className="small warning-text">Not used from the coordinator's reply: {r.delegation.warnings.join(' ')}</div> : null}
                  {research.map((a) => (
                    <AssignmentCard key={a.id} assignment={a} response={a.responseId ? answers.get(a.responseId) : undefined} label={names[a.sessionId] ?? 'Researcher'} session={byId.get(a.sessionId)} projectStatus={p.status} onError={setError} />
                  ))}
                </>
              )}
            </div>
          </Card>
        );
      })}

      {Object.keys(view.usage.bySession).length > 0 && (
        <details className="card">
          <summary className="small muted">Usage by session</summary>
          <table className="usage-table">
            <thead>
              <tr>
                <th>Session</th>
                <th>Requests</th>
                <th>Tokens</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(view.usage.bySession).map(([sid, u]) => (
                <tr key={sid}>
                  <td>{names[sid] ?? sid}</td>
                  <td>{u.requests}</td>
                  <td>
                    {u.promptTokens + u.completionTokens}
                    {u.unreported ? ` (+${u.unreported} unreported)` : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </>
  );
}
