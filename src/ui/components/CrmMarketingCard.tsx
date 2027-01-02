import { useEffect, useRef, useState } from 'react';
import { request } from '../api/client';
import type { MarketingView } from '../../crm/marketingView';
import type { CrmView } from '../../crm/service';
import { Button, Card, Field, Input } from './primitives';

export function CrmMarketingCard({ source }: { source: CrmView }) {
  const [minimum, setMinimum] = useState('10');
  const [result, setResult] = useState<MarketingView>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);

  useEffect(() => {
    setResult(undefined);
    setError('');
    setBusy(false);
    return () => { revision.current++; };
  }, [source]);

  const build = async () => {
    const id = ++revision.current;
    setBusy(true);
    setResult(undefined);
    setError('');
    try {
      const report = await request({ type: 'crmMarketing', minCohort: Number(minimum) });
      if (id === revision.current) setResult(report);
    } catch (e) {
      if (id === revision.current) setError(e instanceof Error ? e.message : 'The local report could not be built.');
    } finally { if (id === revision.current) setBusy(false); }
  };

  return <Card title="Project marketing">
    <p className="small muted">Generate local audience summaries and experiments from reviewed CRM evidence. Link the current ICP in Project Settings to include observed friction from its latest UX audit.</p>
    <Field label="Minimum contacts in a group">
      <Input type="number" min={5} max={1000} value={minimum} disabled={busy} onChange={(e) => {
        setMinimum(e.target.value);
        setResult(undefined);
      }} />
    </Field>
    <Button size="sm" disabled={busy || !Number.isInteger(Number(minimum)) || Number(minimum) < 5 || Number(minimum) > 1000}
      onClick={() => void build()}>{busy ? 'Building report…' : 'Build marketing report'}</Button>
    {error && <p className="result-error small" role="alert">{error}</p>}
    {result?.report.projects.map((project) => {
      const ideas = result.opportunities.filter((idea) => idea.projectId === project.projectId);
      const issues = result.friction[project.projectId] ?? [];
      return <section className="stack small" key={project.projectId}>
        <h3>{project.name}</h3>
        {project.reason && <p>{project.reason}</p>}
        {project.sample > 0 && <>
          <p>Sample {project.sample} · Rule version {project.ruleVersion}
            {project.unknownFitRate !== undefined && ` · Unknown fit ${project.unknownFitRate}%`}
            {project.staleRate !== undefined && ` · Older evidence ${project.staleRate}%`}
          </p>
          {project.sourceMonths && <p className="muted">Sources from {project.sourceMonths.from} to {project.sourceMonths.to}</p>}
          {project.distributions.filter((d) => d.groups.length).map((d) => <p key={d.dimension}>{d.dimension} · {d.groups.map((g) => `${g.value} (${g.count})`).join(', ')}</p>)}
          {project.excluded.length > 0 && <p>Exclusions · {project.excluded.map((x) => `${x.reason.replaceAll('_', ' ')} (${x.count})`).join(', ')}</p>}
          {!!project.overlap.some((x) => x.count) && <p>Other strong fits · {project.overlap.filter((x) => x.count).map((x) => `${result.report.projects.find((p) => p.projectId === x.projectId)?.name} (${x.count})`).join(', ')}</p>}
        </>}
        {issues.length > 0 && <>
          <h4>Observed friction in the linked UX audit</h4>
          <ul>{issues.map((f) => <li key={f.fingerprint}>{f.label} {f.retest} <span className="muted">{f.observedOn} · {f.state} · QA run {f.runId}</span></li>)}</ul>
        </>}
        {result.comparisons[project.projectId]?.map((c) => <p key={c.from}>
          Prior owner review vs current rules · {c.sample} contacts
          {c.same === undefined ? ' · Breakdown withheld at this cohort minimum.' :
            ` · ${c.stricter}% stricter, ${c.same}% unchanged, ${c.looser}% looser.`}
        </p>)}
        {ideas.map((idea) => {
          const finding = project.findings.find((f) => f.id === idea.findingId)!;
          return <details key={idea.findingId}>
            <summary>{finding.value} · {finding.confidence} confidence</summary>
            <p>{idea.rationale}</p>
            <p><strong>Message</strong> {idea.message.text}{idea.message.basis === 'assumption' && ' (hypothesis)'}</p>
            <p><strong>Channel hypothesis</strong> {idea.channel.text}</p>
            <p><strong>Landing page and CTA hypotheses</strong> {idea.landingPage.text} {idea.callToAction.text}</p>
            {issues.length > 0 && <p>Resolve the observed friction and retest it before comparing copy or CTA variants.</p>}
            <p><strong>Measure</strong> {idea.metric} {idea.comparison} {idea.falsifiedIf}</p>
            <ul>{idea.cautions.map((caution) => <li key={caution}>{caution}</li>)}</ul>
          </details>;
        })}
        {project.status === 'ready' && !ideas.length && <p>No group met the evidence threshold for an experiment.</p>}
      </section>;
    })}
  </Card>;
}
