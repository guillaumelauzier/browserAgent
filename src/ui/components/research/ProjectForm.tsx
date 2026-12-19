import { useEffect, useState } from 'react';
import type { ResearchProject, ResearchSessionView } from '../../../research/types';
import { request } from '../../api/client';
import { useBackground } from '../../hooks/useBackground';
import { Button, Card, Field, Input, Select, TextArea, Toggle } from '../primitives';
import { errText } from './labels';

const origin = (u?: string) => {
  try {
    return u ? new URL(u).host : '';
  } catch {
    return '';
  }
};

/** New research project: question, coordinator, researchers, rounds and budget. */
export function ProjectForm({ onCreated, onCancel }: { onCreated: (p: ResearchProject) => void; onCancel: () => void }) {
  const { setPage } = useBackground();
  const [sessions, setSessions] = useState<ResearchSessionView[] | null>(null);
  const [title, setTitle] = useState('');
  const [question, setQuestion] = useState('');
  const [coordinatorId, setCoordinatorId] = useState('');
  const [researcherIds, setResearcherIds] = useState<string[]>([]);
  const [requiredIds, setRequiredIds] = useState<string[]>([]);
  const [rounds, setRounds] = useState(3);
  const [auto, setAuto] = useState(false);
  const [maxRequests, setMaxRequests] = useState('60');
  const [maxTokens, setMaxTokens] = useState('');
  /** Round deadline in minutes; empty for none (#6). */
  const [deadlineMin, setDeadlineMin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    request({ type: 'researchSessionsList' })
      .then((list) => {
        const enabled = list.filter((s) => s.enabled);
        setSessions(enabled);
        setCoordinatorId(enabled.find((s) => s.role === 'coordinator')?.id ?? '');
        setResearcherIds(enabled.filter((s) => s.role === 'researcher').map((s) => s.id));
      })
      .catch((e: unknown) => setError(errText(e)));
  }, []);

  if (!sessions) return <Card title="New research project">{error ?? 'Loading…'}</Card>;
  const coordinators = sessions.filter((s) => s.role === 'coordinator');
  const researchers = sessions.filter((s) => s.role === 'researcher');
  if (!coordinators.length || !researchers.length) {
    return (
      <Card title="New research project">
        <p className="muted">Research needs an enabled coordinator and at least one enabled researcher. Add them in Settings → Research sessions.</p>
        <div className="row end">
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" onClick={() => setPage('settings')}>
            Open Settings
          </Button>
        </div>
      </Card>
    );
  }
  const chosen = sessions.filter((s) => s.id === coordinatorId || researcherIds.includes(s.id));
  const apiHosts = [...new Set(chosen.filter((s) => s.transport === 'api').map((s) => origin(s.api?.baseUrl)))].filter(Boolean);
  const manualNames = chosen.filter((s) => s.transport === 'manual').map((s) => s.name);

  const create = async (start: boolean) => {
    setError(null);
    setBusy(true);
    try {
      const budget = { ...(maxRequests.trim() && { maxRequests: Number(maxRequests) }), ...(maxTokens.trim() && { maxTokens: Number(maxTokens) }) };
      const requiredResearcherIds = requiredIds.filter((id) => researcherIds.includes(id));
      let p = await request({ type: 'researchProjectCreate', input: { title, question, coordinatorId, researcherIds, requiredResearcherIds, maxRounds: rounds, autoDispatch: auto, budget, ...(deadlineMin.trim() && { roundDeadlineMs: Number(deadlineMin) * 60_000 }) } });
      if (start) p = await request({ type: 'researchProjectStart', id: p.id });
      onCreated(p);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="New research project">
      <Field label="Title">
        <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} aria-label="Project title" />
      </Field>
      <Field label="Research question">
        <TextArea rows={4} value={question} onChange={(e) => setQuestion(e.target.value)} aria-label="Research question" />
      </Field>
      <Field label="Coordinator">
        <Select value={coordinatorId} onChange={(e) => setCoordinatorId(e.target.value)} aria-label="Coordinator">
          {coordinators.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Researchers">
        <div className="checks">
          {researchers.map((s) => (
            <label key={s.id} className="check-inline">
              <input
                type="checkbox"
                checked={researcherIds.includes(s.id)}
                onChange={(e) => setResearcherIds((ids) => (e.target.checked ? [...ids, s.id] : ids.filter((x) => x !== s.id)))}
              />
              {s.name} <span className="muted small">({s.transport === 'api' ? 'API' : 'manual'})</span>
            </label>
          ))}
        </div>
      </Field>
      <Field label="Required every round" hint="Optional. A round waits for an answer from each of these before going back to the coordinator.">
        <div className="checks">
          {researchers
            .filter((s) => researcherIds.includes(s.id))
            .map((s) => (
              <label key={s.id} className="check-inline">
                <input
                  type="checkbox"
                  aria-label={`Require ${s.name}`}
                  checked={requiredIds.includes(s.id)}
                  onChange={(e) => setRequiredIds((ids) => (e.target.checked ? [...ids, s.id] : ids.filter((x) => x !== s.id)))}
                />
                {s.name}
              </label>
            ))}
        </div>
      </Field>
      <div className="row">
        <Field label="Rounds">
          <Select value={rounds} onChange={(e) => setRounds(Number(e.target.value))} aria-label="Research rounds">
            {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Max API requests">
          <Input inputMode="numeric" value={maxRequests} onChange={(e) => setMaxRequests(e.target.value)} aria-label="Max API requests" />
        </Field>
        <Field label="Max tokens" hint="Optional">
          <Input inputMode="numeric" value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} aria-label="Max tokens" />
        </Field>
        <Field label="Round deadline (min)" hint="Optional. After it, a round stops waiting and asks you; each request also has its session's own timeout.">
          <Input inputMode="numeric" value={deadlineMin} onChange={(e) => setDeadlineMin(e.target.value)} aria-label="Round deadline in minutes" />
        </Field>
      </div>
      <Toggle checked={auto} onChange={setAuto} label="Send each round without asking" description="Off: you review the coordinator's requests before each round is sent." />
      <div className="small muted" data-testid="research-destinations">
        {apiHosts.length > 0 && <>Your question, the coordinator's requests and the answers will be sent to {apiHosts.join(', ')}. </>}
        {manualNames.length > 0 && <>You relay messages for {manualNames.join(', ')} yourself.</>}
      </div>
      {error && <div className="result-error small" role="status">{error}</div>}
      <div className="row end">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" disabled={busy} onClick={() => void create(false)}>
          Save draft
        </Button>
        <Button size="sm" variant="primary" disabled={busy || !title.trim() || !question.trim()} onClick={() => void create(true)}>
          Start research
        </Button>
      </div>
    </Card>
  );
}
