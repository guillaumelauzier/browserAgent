import { useEffect, useMemo, useRef, useState } from 'react';
import { localDay } from '../../../candidate/facts';
import type { CandidateView } from '../../../candidate/service';
import { DRAFT_LANGUAGES, type DraftLanguage } from '../../../candidate/types';
import { browserForm } from '../../../jobsearch/application/browserForm';
import { fillStep, planStep, withoutFields, type ApplicationTarget, type FormPort, type PlanEntry, type StepPlan, type StepResult } from '../../../jobsearch/application/draft';
import { formSite, type FormSite } from '../../../jobsearch/application/site';
import { AgentError } from '../../../shared/types/results';
import { request } from '../../api/client';
import { Badge, Button, Card, Field, Select } from '../primitives';
import { formAnswers } from './jobFacts';
import { errText, LANGUAGE_LABEL } from './labels';

export interface JobToApply {
  title: string;
  employer: string;
  requisitionId?: string;
}

/** Stops between two fields; the field being typed is finished first. */
export function stoppable(port: FormPort, stopped: () => boolean): FormPort {
  const guard = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => (...a: A): Promise<R> =>
    stopped() ? Promise.reject(new AgentError('INVALID_STATE', 'You stopped it. What was already filled in stays in the form.', false)) : fn(...a);
  return { read: port.read, type: guard(port.type), select: guard(port.select), check: guard(port.check), click: () => Promise.reject(new AgentError('INVALID_ACTION', 'This page never presses a button in a form.', false)) };
}

const label = (e: PlanEntry) => (e.section ? `${e.section}: ${e.label || 'unnamed field'}` : e.label || 'Unnamed field');

/**
 * Fills in one step of an employer's form after the owner reviewed it (#363).
 * The owner opens the form, confirms the site for this job, approves the step,
 * and presses Next and Submit. Nothing is saved, and answers stay out of the
 * timeline and the logs (`confidential`).
 */
export function FormFillCard({ view, job, onClose }: { view: CandidateView; job: JobToApply; onClose: () => void }) {
  const [language, setLanguage] = useState<DraftLanguage>('en');
  const [tab, setTab] = useState<{ id: number; site: FormSite } | null>(null);
  const [origins, setOrigins] = useState<readonly string[]>([]);
  const [plan, setPlan] = useState<StepPlan | null>(null);
  const [skip, setSkip] = useState<ReadonlySet<string>>(new Set());
  const [autosave, setAutosave] = useState(false);
  const [result, setResult] = useState<StepResult | null>(null);
  const [busy, setBusy] = useState<'reading' | 'filling' | null>(null);
  const [error, setError] = useState('');
  const stop = useRef(false);
  // Leaving the page also stops filling.
  useEffect(() => {
    stop.current = false;
    return () => {
      stop.current = true;
    };
  }, []);

  const answers = useMemo(() => formAnswers(view, language, localDay(Date.now())), [view, language]);
  const emails = [...new Set(answers.facts.filter((f) => f.key === 'email').map((f) => f.value))];
  const target: ApplicationTarget = { employer: job.employer, title: job.title, ...(job.requisitionId && { requisitionId: job.requisitionId }), origins, applicantEmail: emails.length === 1 ? emails[0]! : '', mode: 'assisted' };
  // A corrected fact or another language makes the reviewed answers void.
  useEffect(() => {
    setPlan(null);
    setSkip(new Set());
  }, [answers]);

  const confirmed = tab?.site.mode === 'confirm' && origins.includes(tab.site.origin);
  const final = useMemo(() => plan && withoutFields(plan, skip), [plan, skip]);
  const port = (tabId: number) => browserForm((action) => request({ type: 'executeAction', action, initiator: 'user', confidential: true }), tabId);
  const show = (next: StepPlan | null) => {
    setPlan(next);
    setSkip(new Set());
    setAutosave(false);
  };
  const run = async (what: 'reading' | 'filling', fn: () => Promise<void>) => {
    setBusy(what);
    setError('');
    try {
      await fn();
    } catch (e) {
      show(null);
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const useOpenTab = () =>
    run('reading', async () => {
      show(null);
      setResult(null);
      const t = await request({ type: 'getActiveTab' });
      setTab(t ? { id: t.id, site: formSite(t.url, job.employer, Date.now()) } : { id: -1, site: formSite(undefined, job.employer, Date.now()) });
    });
  const read = () =>
    run('reading', async () => {
      setResult(null);
      show(planStep(await port(tab!.id).read(), target, answers.facts, answers.documents));
    });
  const fill = () =>
    run('filling', async () => {
      stop.current = false;
      // The profile may have changed elsewhere since the review.
      const now = formAnswers(await request({ type: 'candidateProfileGet', profileId: view.profile.id }), language, localDay(Date.now()));
      if (JSON.stringify(now) !== JSON.stringify(answers)) throw new AgentError('INVALID_STATE', 'Your facts or files changed since the review. Reopen this profile and read the form again.', false);
      const r = await fillStep(stoppable(port(tab!.id), () => stop.current), target, answers.facts, answers.documents, final!, { planId: final!.id, allow: autosave ? ['autosave'] : [] });
      setResult(r);
      show(r.next ?? null);
    });

  const fills = final?.entries.filter((e) => e.action === 'fill') ?? [];
  const saves = final?.transmissions.filter((t) => t.kind === 'autosave') ?? [];
  const yours = (final?.entries ?? result?.owner ?? []).filter((e) => e.action === 'owner' && !skip.has(e.field)).sort((a, b) => Number(b.required) - Number(a.required));

  return (
    <Card title="Fill in an application form">
      <div className="small"><strong>{job.title}</strong> at <strong>{job.employer}</strong></div>
      <div className="muted small">Open the employer’s form in a tab. You see every answer before it is typed. This page never presses Next or Submit.</div>
      {emails.length !== 1 && <div className="muted small">{emails.length ? 'You approved several e-mail addresses' : 'No e-mail address is approved for forms'}, so a site that shows an account cannot be checked and is refused.</div>}
      <Field label="Language of the form">
        <Select value={language} disabled={busy !== null} onChange={(e) => setLanguage(e.target.value as DraftLanguage)}>
          {DRAFT_LANGUAGES.map((l) => (
            <option key={l} value={l}>{LANGUAGE_LABEL[l]}</option>
          ))}
        </Select>
      </Field>
      <Button disabled={busy !== null} onClick={() => void useOpenTab()}>Use the open tab</Button>
      {tab?.site.mode === 'manual' && <div className="small" data-testid="form-manual">{tab.site.reason} Your approved answers are listed under “Answers for application forms”.</div>}
      {tab?.site.mode === 'confirm' && (
        <>
          <label className="check-inline small">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={busy !== null}
              onChange={(e) => {
                const { origin } = tab.site as { origin: string };
                setOrigins(e.target.checked ? [...origins, origin] : origins.filter((o) => o !== origin));
                show(null);
              }}
            />
            <span>I checked that <strong>{tab.site.origin}</strong> is where {job.employer} takes applications, and that it allows forms to be filled in with a tool. For this job only.</span>
          </label>
          <Button disabled={!confirmed || busy !== null} onClick={() => void read()}>{result ? 'Read the next step' : 'Read the form'}</Button>
        </>
      )}
      {busy && (
        <div className="row small" role="status">
          {busy === 'reading' ? 'Reading…' : 'Filling in…'}
          {busy === 'filling' && <Button size="sm" variant="danger" onClick={() => { stop.current = true; }}>Stop</Button>}
        </div>
      )}
      {error && <div className="result-error small" role="alert">{error}</div>}
      {result && !busy && (
        <div className="small" role="status" data-testid="form-result">
          {result.stopped
            ? <span className="result-error">Stopped: {result.stopped.detail} {result.verified.length} answers were filled in and stay in the form.</span>
            : <><Badge tone="success">Filled in</Badge> {result.verified.length} answers, each read back from the page. {result.next ? 'New fields appeared: review them below.' : 'Complete the rest, check the form and press Next yourself. Then read the next step.'}</>}
        </div>
      )}
      {final && !busy && (
        <div className="stack small" data-testid="form-plan">
          {fills.length + skip.size > 0 ? <strong>To fill in</strong> : <strong>Nothing to fill in on this step</strong>}
          <ul className="memory-list">
            {plan!.entries.filter((e) => e.action === 'fill').map((e) => (
              <li key={e.field}>
                <label className="check-inline">
                  <input
                    type="checkbox"
                    checked={!skip.has(e.field)}
                    onChange={(x) => {
                      const next = new Set(skip);
                      if (x.target.checked) next.delete(e.field);
                      else next.add(e.field);
                      setSkip(next);
                    }}
                  />
                  <span>
                    {label(e)}: {e.before && e.kind !== 'radio' && <><s>{e.before}</s> → </>}<strong>{e.kind === 'radio' ? 'choose this' : e.after}</strong> <span className="muted">{e.source}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          {saves.map((t) => (
            <label key={t.kind} className="check-inline result-error">
              <input type="checkbox" checked={autosave} onChange={(e) => setAutosave(e.target.checked)} />
              <span>{t.detail} Send them to {t.origin} while filling in.</span>
            </label>
          ))}
          {fills.length > 0 && (
            <>
              <div className="muted">A site can save what is typed without saying so. Approving means {final.origin} may receive these answers.</div>
              <Button variant="primary" disabled={saves.length > 0 && !autosave} onClick={() => void fill()}>Approve and fill in {fills.length} {fills.length === 1 ? 'field' : 'fields'}</Button>
            </>
          )}
        </div>
      )}
      {yours.length > 0 && !busy && (
        <details className="small" open data-testid="form-yours">
          <summary>For you to complete ({yours.length})</summary>
          <ul>
            {yours.map((e) => (
              <li key={e.field}>{label(e)}{e.required && ' (required)'}: <span className="muted">{e.reason}{e.after && e.kind !== 'file' && ` Your answer: ${e.after}`}{e.kind === 'file' && e.after && ` ${e.source}`}</span></li>
            ))}
          </ul>
        </details>
      )}
      <Button size="sm" variant="ghost" disabled={busy !== null} onClick={onClose}>Close</Button>
    </Card>
  );
}
