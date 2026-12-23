/**
 * Reviewer panel for the content review (#353). Self-contained: the caller
 * reads the page, runs the review and keeps the decisions. Not mounted yet.
 * All page text is shown as text by React and never as markup.
 */
import { useId, useState } from 'react';
import { TITLES } from '../../../qa/content/advice';
import type { Comparison } from '../../../qa/content/compare';
import type { ContentMap, EvaluationResult, Evaluation, Question, Verdict } from '../../../qa/content/contract';
import { evaluationProblems, itemsById, proposalText } from '../../../qa/content/guard';
import { decide, withDecisions, type DecidedRecommendation, type DecisionKind, type ReviewerDecision } from '../../../qa/content/reviewerDecision';
import { Badge, Button, Card, Empty, Field, Input, Select, TextArea, type Tone } from '../primitives';

export interface ContentReviewPanelProps {
  map: ContentMap;
  results: readonly EvaluationResult[];
  /** For two audiences, from `compareAudiences`. */
  comparison?: Comparison;
  decisions: readonly ReviewerDecision[];
  onDecide: (decision: ReviewerDecision) => void;
  now?: () => number;
}

const QUESTION: Record<Question, string> = {
  offer: 'Can they tell what is offered?',
  relevance: 'Can they tell it is for them?',
  proof: 'Can they find evidence?',
  task: 'Can they do what they came for?',
};
const VERDICT: Record<Verdict, { label: string; tone: Tone }> = {
  yes: { label: 'Yes', tone: 'success' },
  partly: { label: 'Partly', tone: 'warning' },
  no: { label: 'No', tone: 'danger' },
  'insufficient-evidence': { label: 'Insufficient evidence', tone: 'neutral' },
};
const BASIS = { observed: 'Measured on the page', heuristic: 'Rule of thumb', opinion: 'Opinion' } as const;
const DECIDED: Record<DecisionKind, string> = { accept: 'Accepted', reject: 'Rejected', edit: 'Edited' };

export function ContentReviewPanel({ map, results, comparison, decisions, onDecide, now = Date.now }: ContentReviewPanelProps) {
  const [reviewer, setReviewer] = useState('');
  const reviews = results.flatMap((r) => (r.ok ? [r.evaluation] : []));
  // Decisions that belong to none of the reviews shown.
  const past = decisions.filter((d) => !reviews.some((e) => e.recommendations.some((r) => r.id === d.recommendationId)));
  return (
    <div className="stack" data-testid="content-review">
      <p className="small muted">
        Read at {map.viewport.width} × {map.viewport.height}; other screen sizes were not checked. The wording rules know only some phrasings and miss others. Nothing on the page is changed.
      </p>
      {map.truncated && <p className="small warning-text">This page is longer than what is read, so missing answers are not reported.</p>}
      {results.map((r, i) => (r.ok ? null : (
        <Empty key={i} title={r.reason === 'language-not-supported' ? 'Not supported' : 'No review'}>{r.message}</Empty>
      )))}
      {reviews.length > 0 && (
        <Field label="Your name" hint="Saved with each decision."><Input value={reviewer} onChange={(e) => setReviewer(e.target.value)} /></Field>
      )}
      {reviews.map((e) => (
        <AudienceReview key={e.audience.id} map={map} evaluation={e} decisions={decisions} reviewer={reviewer} onDecide={onDecide} now={now} />
      ))}
      {comparison && reviews.length === 2 && <ComparisonView comparison={comparison} a={reviews[0]!} b={reviews[1]!} />}
      {past.length > 0 && (
        <details data-testid="past-decisions">
          <summary>Decisions about something these reviews no longer raise</summary>
          <ul className="small">{past.map((d) => <li key={`${d.recommendationId}-${d.at}`}>{DECIDED[d.decision]} by {d.reviewer}: “{d.original.quote}”. {d.reason}</li>)}</ul>
        </details>
      )}
    </div>
  );
}

type Shared = Pick<ContentReviewPanelProps, 'map' | 'decisions' | 'onDecide'> & { evaluation: Evaluation; reviewer: string; now: () => number };

function AudienceReview({ map, evaluation, decisions, reviewer, onDecide, now }: Shared) {
  if (evaluationProblems(map, evaluation).length) return <Empty title="Not shown">This review does not match the page it was made from. Run it again.</Empty>;
  const { current } = withDecisions(evaluation, decisions);
  const { label, version } = evaluation.audience;
  return (
    <Card title={version ? `${label} (${version})` : label}>
      <ul className="stack">
        {evaluation.answers.map((a) => (
          <li key={a.question}>
            <strong>{QUESTION[a.question]}</strong> <Badge tone={VERDICT[a.verdict].tone}>{VERDICT[a.verdict].label}</Badge>
            <div className="small">{a.statement}</div>
            <Quotes map={map} ids={a.cites} />
          </li>
        ))}
      </ul>
      {current.length === 0 && <p className="small muted">The rules found nothing to change for this audience.</p>}
      {current.map((r) => (
        <RecommendationView key={r.recommendation.id} map={map} evaluation={evaluation} item={r} reviewer={reviewer} onDecide={onDecide} now={now} />
      ))}
    </Card>
  );
}

function Quotes({ map, ids }: { map: ContentMap; ids: readonly string[] }) {
  const items = itemsById(map);
  if (!ids.length) return null;
  return (
    <ul className="small muted">
      {ids.map((id) => (
        <li key={id}>“{items.get(id)?.quote || 'no visible text'}” <span className="mono">{id}</span></li>
      ))}
    </ul>
  );
}

function RecommendationView({ map, evaluation, item, reviewer, onDecide, now }: Omit<Shared, 'decisions'> & { item: DecidedRecommendation }) {
  const r = item.recommendation;
  const proposed = proposalText(r.proposal);
  const [decision, setDecision] = useState<DecisionKind>('accept');
  const [reason, setReason] = useState('');
  const [text, setText] = useState(proposed);
  const [error, setError] = useState('');
  const headingId = useId();
  const save = () => {
    const result = decide(evaluation, r, { decision, reason, reviewer, at: now(), ...(decision === 'edit' ? { text } : {}) });
    setError(result.ok ? '' : result.reason);
    if (!result.ok) return;
    setReason('');
    onDecide(result.decision);
  };
  return (
    <section className="stack" aria-labelledby={headingId} data-testid={`rec-${r.code}`}>
      <h3 id={headingId} className="section-title">{TITLES[r.code]}{r.topic ? `: ${r.topic}` : ''}</h3>
      <div className="row">
        <Badge tone={r.priority.level === 'high' ? 'danger' : r.priority.level === 'medium' ? 'warning' : 'neutral'}>{r.priority.level} priority</Badge>
        <Badge>{BASIS[r.basis]}</Badge>
      </div>
      <dl className="facts small">
        <dt>{r.code === 'topic-missing' ? 'Next to' : 'On the page'}</dt><dd>“{r.existing.quote || 'no visible text'}”</dd>
        <dt>{r.proposal.kind === 'copy' ? 'Proposed copy' : 'Proposed change'}</dt><dd>{proposed}</dd>
        <dt>Why</dt><dd>{r.rationale} {r.priority.reason}</dd>
        {r.drivers.length > 0 && <><dt>Because of</dt><dd>{r.drivers.map((d) => `${d.kind}: ${d.text}`).join('; ')}</dd></>}
        <dt>Tradeoff</dt><dd>{r.tradeoffs}</dd>
        <dt>Screens</dt><dd>{r.breakpoints.join(', ')}</dd>
        <dt>Measure</dt><dd>{r.experiment.metric}. Task: {r.experiment.task}. Compare the present page with the change.</dd>
      </dl>
      <details><summary className="small">Evidence</summary><Quotes map={map} ids={r.cites} /></details>
      {item.decision && (
        <p className="small" role="status">
          <strong>{DECIDED[item.decision.decision]}</strong> by {item.decision.reviewer}: {item.decision.reason}
          {item.decision.text && <> Reviewer’s text: “{item.decision.text}”.</>}
          {item.changedSince && <span className="warning-text"> The page, the proposal or the audience changed since. It was decided on “{item.decision.original.quote}”, with the proposal “{item.decision.original.proposed}”.</span>}
        </p>
      )}
      <details>
        <summary className="small">{item.decision ? 'Change the decision' : 'Decide'}</summary>
        <div className="stack">
          <Field label="Decision">
            <Select value={decision} onChange={(e) => setDecision(e.target.value as DecisionKind)}>
              <option value="accept">Accept</option>
              <option value="reject">Reject</option>
              <option value="edit">Edit</option>
            </Select>
          </Field>
          {decision === 'edit' && <Field label="Your text" hint="Facts you add are not checked."><TextArea value={text} onChange={(e) => setText(e.target.value)} /></Field>}
          <Field label="Reason"><Input value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          {error && <p className="error-text small" role="alert">{error}</p>}
          <Button size="sm" onClick={save}>Save decision</Button>
        </div>
      </details>
    </section>
  );
}

function ComparisonView({ comparison, a, b }: { comparison: Comparison; a: Evaluation; b: Evaluation }) {
  const labels = new Map([a, b].map((e) => [e.audience.id, e.audience.label]));
  const titles = new Map([...a.recommendations, ...b.recommendations].map((r) => [r.id, `${TITLES[r.code]}${r.topic ? `: ${r.topic}` : ''} (“${r.existing.quote}”)`]));
  const List = ({ title, ids }: { title: string; ids: readonly string[] }) =>
    ids.length ? <div><h3 className="section-title">{title}</h3><ul className="small">{ids.map((id) => <li key={id}>{titles.get(id)}</li>)}</ul></div> : null;
  return (
    <Card title="Both audiences">
      <h3 className="section-title">Where they disagree</h3>
      {comparison.conflicts.length === 0 && <p className="small muted">No conflicting changes.</p>}
      {comparison.conflicts.map((c, i) => (
        <div key={i} className="stack small" data-testid="conflict">
          <strong>{c.about}</strong>
          <span>{c.why}</span>
          <ul>{c.sides.map((s) => <li key={s.audienceId}>{labels.get(s.audienceId)}: {s.wants} Because of {s.drivers.length ? s.drivers.map((d) => `${d.kind}: ${d.text}`).join('; ') : 'the page itself'}.</li>)}</ul>
        </div>
      ))}
      <List title="Where they agree" ids={comparison.agree.map((x) => x.a)} />
      <List title={`Only for ${a.audience.label}`} ids={comparison.onlyA} />
      <List title={`Only for ${b.audience.label}`} ids={comparison.onlyB} />
    </Card>
  );
}
