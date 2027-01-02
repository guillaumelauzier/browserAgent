import { useEffect, useMemo, useRef, useState } from 'react';
import { localDay } from '../../../candidate/facts';
import type { CandidateView } from '../../../candidate/service';
import { DRAFT_LANGUAGES, type DraftLanguage } from '../../../candidate/types';
import { checkPage, fillStep, planStep, withoutFields, type ApplicationTarget, type FormPort, type PlanEntry, type StepPlan, type StepResult } from '../../../jobsearch/application/draft';
import { formSite, type FormSite, type FormSourceScope } from '../../../jobsearch/application/site';
import { reviewPayload, submitApproved, type ApplicationRecord, type JobContext, type PayloadReview, type SubmitResult } from '../../../jobsearch/application/submission';
import { AgentError } from '../../../shared/types/results';
import { request } from '../../api/client';
import { ApplicationReview } from '../jobs/ApplicationReview';
import { applicationLedger, pageInTab } from '../jobs/applications';
import { Badge, Button, Card, Field, Select } from '../primitives';
import { formAnswers } from './jobFacts';
import { errText, LANGUAGE_LABEL } from './labels';

export interface JobToApply {
  title: string;
  employer: string;
  requisitionId?: string;
  /** What identifies the job on any board: no second application is sent. */
  jobKeys: string[];
  /** The listing's claimed application page is informational until the owner verifies it. */
  advertisedUrl?: string;
  sourceScope?: FormSourceScope;
  manualReason?: string;
  /** Last day the listing accepts applications. */
  deadline?: string;
}

/** Stops between two fields; the field being typed is finished first. */
export function stoppable(port: FormPort, stopped: () => boolean): FormPort {
  const guard = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => (...a: A): Promise<R> =>
    stopped() ? Promise.reject(new AgentError('INVALID_STATE', 'You stopped it. What was already filled in stays in the form.', false)) : fn(...a);
  return { read: port.read, type: guard(port.type), select: guard(port.select), check: guard(port.check), click: () => Promise.reject(new AgentError('INVALID_ACTION', 'Filling in never presses a button in a form.', false)) };
}

type Busy = 'reading' | 'filling' | 'sending';
const BUSY: Record<Busy, string> = { reading: 'Reading…', filling: 'Filling in…', sending: 'Sending. The browser asks you once more before it presses Submit…' };
const today = () => localDay(Date.now());

const label = (e: PlanEntry) => (e.section ? `${e.section}: ${e.label || 'unnamed field'}` : e.label || 'Unnamed field');

function Sent({ result }: { result: SubmitResult }) {
  if (result.outcome === 'paused') return <div className="result-error small" role="alert" data-testid="form-sent">Nothing was sent. {result.reason}</div>;
  const { status, reference, history } = result.record;
  const evidence = history[history.length - 1]?.evidence;
  return (
    <div className="small" role="status" data-testid="form-sent">
      {status === 'confirmed' && <><Badge tone="success">Confirmed</Badge> The employer’s site confirmed this application{reference && `, reference ${reference}`}.</>}
      {status === 'submitted' && <><Badge>Submitted</Badge> Keep an eye out for a confirmation that names this job.</>}
      {status === 'uncertain' && <><Badge tone="warning">Uncertain</Badge> It may have arrived. Do not send it again: look for a confirmation on the site or in your e-mail, then use “My applications”.</>}
      {status === 'draft' && <><Badge tone="warning">Not sent</Badge> Review it again to try once more.</>}
      <div className="muted">{evidence}</div>
    </div>
  );
}

/**
 * Fills in one step of an employer's form after the owner reviewed it (#363).
 * The owner opens the form, confirms the site for this job, approves the step,
 * and presses Next. On the last page the whole application is reviewed, and
 * Submit is pressed once for exactly what the owner approved (#364). Answers
 * are not saved and stay out of the timeline and the logs (`confidential`).
 */
export function FormFillCard({ view, job, onChanged, onClose }: { view: CandidateView; job: JobToApply; /** An application was recorded. */ onChanged: () => Promise<void>; onClose: () => void }) {
  const [language, setLanguage] = useState<DraftLanguage>(() => {
    const listingLanguage = DRAFT_LANGUAGES.find((item) => item === job.sourceScope?.locale.split('-')[0]);
    const date = today();
    const hasAnswers = (item: DraftLanguage) => formAnswers(view, item, date).facts.length > 0;
    // A listing's market can supply a default locale even for a form written in another language.
    if (listingLanguage && hasAnswers(listingLanguage)) return listingLanguage;
    return DRAFT_LANGUAGES.find(hasAnswers) ?? listingLanguage ?? 'en';
  });
  const [tab, setTab] = useState<{ id: number; url?: string; site: FormSite } | null>(null);
  const [origins, setOrigins] = useState<readonly string[]>([]);
  const [plan, setPlan] = useState<StepPlan | null>(null);
  const [skip, setSkip] = useState<ReadonlySet<string>>(new Set());
  const [autosave, setAutosave] = useState(false);
  const [result, setResult] = useState<StepResult | null>(null);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [review, setReview] = useState<{ id: string; tabId: number; ctx: JobContext; page: PayloadReview; similar: ApplicationRecord[] } | null>(null);
  const [sent, setSent] = useState<SubmitResult | null>(null);
  const [error, setError] = useState('');
  const stop = useRef(false);
  // Leaving the page also stops filling.
  useEffect(() => {
    stop.current = false;
    return () => {
      stop.current = true;
    };
  }, []);

  const answers = useMemo(() => formAnswers(view, language, today()), [view, language]);
  const emails = [...new Set(answers.facts.filter((f) => f.key === 'email').map((f) => f.value))];
  const target: ApplicationTarget = { employer: job.employer, title: job.title, ...(job.requisitionId && { requisitionId: job.requisitionId }), origins, applicantEmail: emails.length === 1 ? emails[0]! : '', mode: job.manualReason ? 'manual' : 'assisted' };
  // A corrected fact or another language makes the reviewed answers void.
  useEffect(() => {
    setReview(null);
    setPlan(null);
    setSkip(new Set());
  }, [answers]);

  const confirmed = tab?.site.mode === 'confirm' && origins.includes(tab.site.origin);
  const final = useMemo(() => plan && withoutFields(plan, skip), [plan, skip]);
  const show = (next: StepPlan | null) => {
    setReview(null);
    setPlan(next);
    setSkip(new Set());
    setAutosave(false);
  };
  const run = async (what: Busy, fn: () => Promise<void>) => {
    setBusy(what);
    setError('');
    setSent(null);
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
      if (job.manualReason) {
        setTab({ id: -1, site: { mode: 'manual', reason: job.manualReason } });
        return;
      }
      const t = await request({ type: 'getActiveTab' });
      setTab(t ? { id: t.id, url: t.url, site: formSite(t.url, job.employer, Date.now(), 'draft_form', job.sourceScope) } : { id: -1, site: formSite(undefined, job.employer, Date.now()) });
    });
  const read = () =>
    run('reading', async () => {
      setResult(null);
      show(planStep(await pageInTab(tab!.id).read(), target, answers.facts, answers.documents));
    });
  /** The profile may have changed elsewhere since the review. */
  const unchanged = async () => {
    const now = formAnswers(await request({ type: 'candidateProfileGet', profileId: view.profile.id }), language, today());
    if (JSON.stringify(now) !== JSON.stringify(answers)) throw new AgentError('INVALID_STATE', 'Your facts or files changed since the review. Reopen this profile and read the form again.', false);
  };
  const fill = () =>
    run('filling', async () => {
      stop.current = false;
      await unchanged();
      const r = await fillStep(stoppable(pageInTab(tab!.id), () => stop.current), target, answers.facts, answers.documents, final!, { planId: final!.id, allow: autosave ? ['autosave'] : [] });
      setResult(r);
      show(r.next ?? null);
    });

  const look = () =>
    run('reading', async () => {
      show(null);
      setResult(null);
      const { id: tabId } = tab!;
      const allowed = formSite(tab!.url, job.employer, Date.now(), 'submit_application', job.sourceScope);
      if (allowed.mode === 'manual') throw new AgentError('POLICY_BLOCKED', allowed.reason, false);
      const port = pageInTab(tabId);
      const page = await (port.readForSubmit?.() ?? port.read());
      const liveSite = formSite(page.url, job.employer, Date.now(), 'submit_application', job.sourceScope);
      if (liveSite.mode === 'manual') throw new AgentError('POLICY_BLOCKED', liveSite.reason, false);
      const problem = checkPage(page, target);
      if (problem) throw new AgentError('INVALID_STATE', problem.detail, false);
      const ctx: JobContext = { target, jobKeys: job.jobKeys, documents: answers.documents, ...(job.deadline && { deadline: job.deadline }) };
      const read = await reviewPayload(page, ctx);
      if (job.deadline && job.deadline < today()) read.problems.push(`The listing closed on ${job.deadline}.`);
      const ledger = applicationLedger();
      const { id } = await ledger.open(ctx);
      if (!read.problems.length) await ledger.awaitApproval(id, read);
      setReview({ id, tabId, ctx, page: read, similar: await ledger.similarTo(id) });
      await onChanged();
    });
  const send = (fingerprint: string, notDuplicates: string[]) => {
    const { id, tabId, ctx } = review!;
    return run('sending', async () => {
      await unchanged();
      try {
        setSent(await submitApproved(id, ctx, { id: crypto.randomUUID(), fingerprint, approvedAt: Date.now(), notDuplicates }, { ledger: applicationLedger(), port: pageInTab(tabId), today: today(), wait: () => new Promise((r) => setTimeout(r, 1_500)) }));
      } finally {
        show(null);
        await onChanged();
      }
    });
  };
  const sentByHand = () =>
    run('reading', async () => {
      const ledger = applicationLedger();
      const { id } = await ledger.open({ target, jobKeys: job.jobKeys });
      await ledger.ownerDecision(id, 'submitted', 'I pressed Submit myself.');
      show(null);
      setSent({ outcome: 'settled', record: (await ledger.list()).find((r) => r.id === id)! });
      await onChanged();
    });

  const fills = final?.entries.filter((e) => e.action === 'fill') ?? [];
  const saves = final?.transmissions.filter((t) => t.kind === 'autosave') ?? [];
  const yours = (final?.entries ?? result?.owner ?? []).filter((e) => e.action === 'owner' && !skip.has(e.field)).sort((a, b) => Number(b.required) - Number(a.required));

  return (
    <>
    <Card title="Fill in an application form">
      <div className="small"><strong>{job.title}</strong> at <strong>{job.employer}</strong></div>
      <div className="muted small">Open the employer’s form in a tab. You see every answer before it is typed. You press Next yourself. Submit is pressed once, and only after you approved the whole application.</div>
      {job.advertisedUrl && <p className="small muted">Address published in the listing {job.advertisedUrl}</p>}
      {job.manualReason && <p className="warning-text small">{job.manualReason}</p>}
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
            <span>I checked that <strong>{tab.site.origin}</strong> is where {job.employer} takes applications, and that it allows forms to be filled in and sent with a tool. For this job only.</span>
          </label>
          <Button disabled={!confirmed || busy !== null} onClick={() => void read()}>{result ? 'Read the next step' : 'Read the form'}</Button>
          <Button disabled={!confirmed || busy !== null} onClick={() => void look()}>Last page: review and send</Button>
        </>
      )}
      {busy && (
        <div className="row small" role="status">
          {BUSY[busy]}
          {busy === 'filling' && <Button size="sm" variant="danger" onClick={() => { stop.current = true; }}>Stop</Button>}
        </div>
      )}
      {error && <div className="result-error small" role="alert">{error}</div>}
      {sent && !busy && <Sent result={sent} />}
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
      <div className="row wrap">
        <Button size="sm" variant="ghost" disabled={busy !== null || sent?.outcome === 'settled'} onClick={() => void sentByHand()}>I sent it myself</Button>
        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={onClose}>Close</Button>
      </div>
    </Card>
    {review && !busy && <ApplicationReview review={review.page} busy={false} similar={review.similar} earlierSteps onApprove={(f, others) => void send(f, others)} />}
    </>
  );
}
