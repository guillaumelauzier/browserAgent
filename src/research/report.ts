import type { AssignmentState, ResearchProjectDetail, ResearchResponse } from './types';
import { followUpQuestions, gapLines, reviewCounts, reviewEvidence, unknownReportSources, type EvidenceReview, type EvidenceReviewInput } from './evidenceReview';
import { checkSourceUrl, groupSources, sourceCandidates, sourceEvidenceId, sourceResponses, type ProjectSourceState, type SourceUrlPolicy } from './sources';
import { summarizeUsage, tokensOf } from './usage';

export interface ReportSource {
  /** Canonical URL (see sources.ts): http(s), public host, no credentials, fragment or tracking parameters. */
  url: string;
  /** Stable per project and canonical URL (#7). */
  evidenceId: string;
  /** Session names that cited it. */
  citedBy: string[];
  /** Returned by the platform as a citation (rather than only mentioned in the answer text). */
  fromPlatform: boolean;
  /** The user's verdict as recorded on the answers; `stale` when it aged out or newer evidence arrived. */
  state: ProjectSourceState;
}

/**
 * Every source in the answers: platform citations first-class, then links
 * mentioned in the text. Links refused by the source URL policy (not http(s),
 * credentials, private or local hosts) are left out.
 */
export function collectSources(detail: Pick<ResearchProjectDetail, 'project' | 'assignments' | 'responses'>, opts: { now?: number; policy?: SourceUrlPolicy } = {}): ReportSource[] {
  const byUrl = new Map<string, ReportSource>();
  const stored = new Map(groupSources(detail, { now: opts.now ?? Date.now() }).map((g) => [g.canonicalUrl, g.state]));
  const add = (raw: string, session: string, fromPlatform: boolean) => {
    const checked = checkSourceUrl(raw, opts.policy);
    if (!checked.ok) return;
    const url = checked.url;
    const s = byUrl.get(url) ?? { url, evidenceId: sourceEvidenceId(detail.project.id, url), citedBy: [], fromPlatform: false, state: stored.get(url) ?? 'unverified' };
    if (!s.citedBy.includes(session)) s.citedBy.push(session);
    s.fromPlatform ||= fromPlatform;
    byUrl.set(url, s);
  };
  for (const r of sourceResponses(detail)) {
    const name = detail.project.sessionNames[r.sessionId] ?? r.sessionId;
    for (const c of sourceCandidates(r)) add(c.raw, name, c.fromPlatform);
  }
  return [...byUrl.values()];
}

/** Puts text in a blockquote, so headings or rules inside it cannot change the report's structure. */
export function quote(text: string): string {
  return text
    .split('\n')
    .map((l) => (l.trim() ? `> ${l}` : '>'))
    .join('\n');
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

const FINISH: Record<ResearchResponse['finishReason'], string> = {
  stop: '',
  manual: ' (pasted by the user)',
  length: ' (cut off by a length limit)',
  content_filter: ' (filtered by the platform)',
  other: ' (did not finish normally)',
};

const NO_ANSWER: Partial<Record<AssignmentState, string>> = {
  skipped: 'Skipped by the user.',
  pending: 'Not sent.',
  sending: 'Still waiting for the answer.',
  needs_user: 'Waiting for the user.',
  uncertain: 'Result unknown.',
  failed: 'Failed.',
};

function reviewInput(detail: ResearchProjectDetail, now: number): EvidenceReviewInput {
  const name = (id: string) => detail.project.sessionNames[id] ?? id;
  const responses = new Map(detail.responses.map((r) => [r.id, r]));
  const asked = detail.assignments.filter((a) => a.kind !== 'coordinate');
  const answerOf = (a: (typeof asked)[number]) => (a.responseId && (a.state === 'completed' || a.state === 'incomplete') ? responses.get(a.responseId) : undefined);
  const answered = new Set(asked.filter((a) => a.state === 'completed' && answerOf(a)?.text.trim()).map((a) => a.prompt.trim()));
  const states = new Map(groupSources(detail, { now }).map((g) => [g.canonicalUrl, g.state]));
  return {
    documents: asked.flatMap((a) => {
      const r = answerOf(a);
      return r ? [{ id: a.id, researcher: name(a.sessionId), text: r.text, ...(r.citations && { citations: r.citations }) }] : [];
    }),
    // A request that was answered in full later, by anyone, is not a gap.
    missing: asked.filter((a) => !answered.has(a.prompt.trim())).map((a) => ({ researcher: name(a.sessionId), request: a.prompt, reason: a.state === 'incomplete' ? 'the answer is incomplete.' : oneLine(NO_ANSWER[a.state] ?? 'no usable answer.').toLowerCase() })),
    sourceState: (url) => states.get(url),
  };
}

/** Comparison of every answer in the project: duplicate sources, possible conflicts, sourcing and open points (#62). */
export function reviewProject(detail: ResearchProjectDetail, opts: { now: number }): EvidenceReview {
  return reviewEvidence(reviewInput(detail, opts.now));
}

function evidenceSection(detail: ResearchProjectDetail, now: number, summary: string | undefined): string[] {
  const input = reviewInput(detail, now);
  const out = ['## Evidence check', ''];
  if (!input.documents.length) return [...out, '_There are no answers to compare._', ''];
  const review = reviewEvidence(input);
  out.push('Made by comparing wording, figures and links on this computer. It does not show what is true: a possible conflict may be about different things, and a well-sourced statement can still be wrong.', '');
  out.push(...reviewCounts(review).split('\n').map((l) => `- ${l}`));
  if (review.truncated) out.push('- The answers are long, so only part of them was compared.');
  const unknown = summary ? unknownReportSources(summary, input.documents) : [];
  if (unknown.length) out.push(`- The summary cites ${unknown.length} link(s) that no researcher returned: ${unknown.slice(0, 20).map((u) => `<${u}>`).join(', ')}`);
  out.push('');
  if (review.gaps.length) {
    out.push('**Open points**', '', quote(gapLines(review, 20).map((l, i) => `${i + 1}. ${l}`).join('\n')), '');
    out.push('**Suggested follow-up questions**', '', quote(followUpQuestions(review, 10).map((l, i) => `${i + 1}. ${oneLine(l)}`).join('\n')), '');
  }
  return out;
}

/**
 * The research report as Markdown: the coordinator's summary, the sources,
 * and the full log of requests and answers. Nothing is shortened. Model text
 * is quoted, never interpreted.
 */
export function buildReport(detail: ResearchProjectDetail, opts: { now: number }): string {
  const { project: p } = detail;
  const name = (id: string) => p.sessionNames[id] ?? id;
  const responses = new Map(detail.responses.map((r) => [r.id, r]));
  const usage = summarizeUsage(detail);
  const runs = [...detail.runs].sort((a, b) => a.round - b.round);
  const summary = [...runs].reverse().find((r) => r.delegation?.done && r.delegation.report)?.delegation?.report;
  const researchRuns = runs.filter((r) => detail.assignments.some((a) => a.runId === r.id && a.kind !== 'coordinate'));
  const out: string[] = [];

  out.push(`# ${oneLine(p.title)}`, '');
  out.push('**Research question**', '', quote(p.question), '');
  out.push(
    `- Coordinator: ${name(p.coordinatorId)}`,
    `- Researchers: ${p.researcherIds.map(name).join(', ')}`,
    `- Research rounds: ${researchRuns.length} of up to ${p.maxRounds}`,
    `- Status: ${p.status.replace('_', ' ')}`,
    `- Generated: ${new Date(opts.now).toISOString()}`,
    '',
  );

  out.push('## Summary', '');
  if (summary) out.push(`Written by the coordinator (${name(p.coordinatorId)}).`, '', quote(summary), '');
  else out.push(`_The coordinator has not written a final summary; the project is ${p.status.replace('_', ' ')}._`, '');

  const sources = collectSources(detail, { now: opts.now });
  out.push('## Sources', '');
  if (!sources.length) out.push('_No sources were returned or mentioned._', '');
  else {
    sources.forEach((s, i) => out.push(`${i + 1}. <${s.url}> — ${s.fromPlatform ? 'returned by' : 'mentioned by'} ${s.citedBy.join(', ')} · ${s.evidenceId} · ${s.state}`));
    out.push('');
  }

  out.push(...evidenceSection(detail, opts.now, summary));

  out.push('## Research log', '');
  if (!researchRuns.length) out.push('_No research requests were made._', '');
  for (const run of researchRuns) {
    out.push(`### Round ${run.round}`, '');
    const mine = detail.assignments.filter((a) => a.runId === run.id && a.kind !== 'coordinate').sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    mine.forEach((a, i) => {
      out.push(`#### ${run.round}.${i + 1} ${name(a.sessionId)}`, '', '**Request**', '', quote(a.prompt), '');
      const r = a.responseId ? responses.get(a.responseId) : undefined;
      if (r && (a.state === 'completed' || a.state === 'incomplete')) {
        out.push(`**Answer**${FINISH[r.finishReason]}`, '', r.text.trim() ? quote(r.text) : '_(empty)_', '');
      } else {
        out.push(`_${NO_ANSWER[a.state] ?? 'No answer.'}_`, '');
      }
    });
  }

  out.push('## Notes', '');
  const unused = runs.flatMap((r) => r.delegation?.warnings ?? []);
  if (unused.length) out.push(`- Parts of the coordinator's replies were not used: ${unused.map(oneLine).join(' ')}`);
  out.push(`- API requests: ${usage.total.requests}; reported tokens: ${tokensOf(usage.total)}${usage.total.unreported ? `; ${usage.total.unreported} answer(s) without usage figures` : ''}.`);
  out.push('- This report was assembled from answers written by AI models. Check important claims against the sources.');
  return `${out.join('\n')}\n`;
}
