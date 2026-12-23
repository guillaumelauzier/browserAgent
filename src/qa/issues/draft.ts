/**
 * The text of an issue or comment for one finding (#356). It is made only from
 * the redacted finding of a saved run, never from a page or a raw record.
 * Every value goes through the redaction once more, because the owner may have
 * configured private addresses since, and is then escaped for Markdown.
 */
import { sha256Hex } from '../../research/orchestration/promptLibrary';
import { AgentError } from '../../shared/types/results';
import type { RedactedFinding } from '../findings/group';
import { redactText } from '../findings/text';
import { escapeMarkdown } from '../report/markdown';
import type { QaRun } from '../report/run';
import { buildReport, plural, STATE_LABELS, type EvidenceView, type FindingView } from '../report/view';
import type { Annotation } from '../report/annotations';
import { SOURCE_LABELS, retestedBuild, type HistoryEntry } from '../retest/history';
import { OUTCOME_LABELS } from '../retest/outcome';

/** GitHub's limits are 256 and 65,536 characters. */
const MAX_TITLE = 256;
const MAX_BODY = 60_000;
const MAX_LISTED = 10;
export const MAX_EVIDENCE = 10;

export interface IssueSource {
  readonly projectKey: string;
  readonly view: FindingView;
  /** The view names the reviewer of a priority; a public issue must not. */
  readonly priorityReason: string;
}

/** Only established findings may be posted. Others can be copied as text, marked as what they are. */
export const isPublishable = (f: Pick<FindingView, 'state'>): boolean => f.state === 'confirmed' || f.state === 'intermittent';

export function issueSource(run: QaRun, annotations: readonly Annotation[], fingerprint: string): IssueSource | undefined {
  const { defects, hypotheses, untested } = run.snapshot;
  const finding: RedactedFinding | undefined = [...defects, ...hypotheses, ...untested].find((f) => f.fingerprint === fingerprint);
  const view = buildReport(run, annotations).findings.find((f) => f.fingerprint === fingerprint);
  if (!finding || !view) return undefined;
  const { explanation, override } = finding.priority;
  return { projectKey: finding.projectKey, view, priorityReason: explanation + (override ? ` Reason: ${override.reason}` : '') };
}

const safe = (text: string): string => escapeMarkdown(redactText(text, 2000));
const listed = (xs: readonly string[]): string => xs.slice(0, MAX_LISTED).map(safe).join(', ') + (xs.length > MAX_LISTED ? ` and ${xs.length - MAX_LISTED} more` : '');

function title(text: string, prefix = ''): string {
  let cut = redactText(text, 200);
  while (prefix.length + escapeMarkdown(cut).length > MAX_TITLE) cut = `${cut.slice(0, -10).replace(/[\ud800-\udbff]$/, '')}…`;
  return prefix + escapeMarkdown(cut);
}

/** The text evidence with the given references. Images are never sent. */
function selected(f: FindingView, refs: readonly string[]): (EvidenceView & { where: string })[] {
  if (refs.length > MAX_EVIDENCE) throw new AgentError('INVALID_ACTION', `Select at most ${MAX_EVIDENCE} pieces of evidence.`, false);
  const all = f.occurrences.flatMap((o) => o.evidence.filter((e) => !e.image).map((e) => ({ ...e, where: `${o.route}, ${o.device}` })));
  return [...new Set(refs)].map((ref) => all.find((e) => e.ref === ref) ?? fail('The selected evidence is no longer in this run.'));
}
const fail = (message: string): never => {
  throw new AgentError('INVALID_ACTION', message, false);
};

const environment = (f: FindingView): string =>
  [`- **Build:** ${listed(f.builds)}`, `- **Route:** ${listed(f.routes)}`, `- **Viewport:** ${listed(f.devices)}`, `- **User state:** ${listed(f.userStates)}`].join('\n');
const frequency = (f: FindingView): string => (f.state === 'untested' ? 'The check did not run.' : `${f.frequency.failures} of ${plural(f.frequency.attempts, 'attempt')} failed. ${safe(f.stateReason)}`);
const evidenceBlocks = (f: FindingView, refs: readonly string[]): string[] => {
  const chosen = selected(f, refs);
  return chosen.length ? ['### Evidence', ...chosen.map((e) => `- ${safe(e.where)}: ${safe(e.text)}`)] : [];
};
/** The visible line that later searches look for. */
const idLine = (f: FindingView): string => `Finding ID: \`${f.fingerprint}\``;

function finish(blocks: readonly string[]): string {
  const body = blocks.join('\n\n');
  if (body.length > MAX_BODY) throw new AgentError('INVALID_ACTION', 'The text is too long for a GitHub issue. Select less evidence.', false);
  return body;
}

export interface IssueText {
  title: string;
  body: string;
}

export function draftIssue({ view: f, priorityReason }: IssueSource, evidence: readonly string[], regressionOf?: number): IssueText {
  const effects = [f.impact.blocksCriticalPath && 'It blocks a critical path.', f.impact.accessibilityBarrier && 'It is an accessibility barrier.'].filter(Boolean);
  return {
    title: title(f.title, regressionOf === undefined ? '' : 'Regression: '),
    body: finish([
      ...(isPublishable(f) ? [] : [`> **${STATE_LABELS[f.state]}, not a confirmed defect.** ${safe(f.stateReason)}`]),
      ...(regressionOf === undefined ? [] : [`Seen again after #${regressionOf} was closed.`]),
      '### Summary',
      safe(f.failureCondition),
      '### Impact',
      [`- **Severity:** ${f.severity.level}. ${safe(f.severity.rationale)}`, `- **Priority:** ${safe(priorityReason)}`, `- **Audience:** ${listed(f.audiences)} (reach: ${f.reach})`, ...effects.map((e) => `- ${e}`), ...(f.workaround ? [`- **Workaround:** ${safe(f.workaround)}`] : [])].join('\n'),
      '### Environment',
      environment(f),
      '### Steps to reproduce',
      f.steps.length ? f.steps.map((s, i) => `${i + 1}. ${safe(s)}`).join('\n') : 'No steps were recorded.',
      '### Expected',
      safe(f.expected),
      '### Actual',
      safe(f.actual),
      '### Frequency',
      frequency(f),
      ...evidenceBlocks(f, evidence),
      '### Acceptance tests',
      f.criteria.map((c) => `- [ ] ${safe(c)}`).join('\n'),
      idLine(f),
    ]),
  };
}

export function draftComment({ view: f }: IssueSource, evidence: readonly string[], closed: boolean): string {
  return finish([closed ? 'This was seen again after the issue was closed.' : 'This was seen again.', environment(f), `**Actual:** ${safe(f.actual)}`, `**Frequency:** ${frequency(f)}`, ...evidenceBlocks(f, evidence), idLine(f)]);
}

/**
 * The result of a retest (#357). The outcome and its reason are our own words;
 * the site address, the audience and the other private conditions are left out.
 */
export function draftRetest({ view: f }: IssueSource, r: HistoryEntry): string {
  const build = retestedBuild(r);
  if (r.fingerprint !== f.fingerprint || !build) return fail('This result does not name one build of this finding.');
  return finish([
    `**Retested on build ${safe(build)}: ${OUTCOME_LABELS[r.outcome].toLowerCase()}.** ${safe(r.reason)}`,
    [`- **Tested:** ${new Date(r.testedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`, `- **How:** ${SOURCE_LABELS[r.source]}`, ...r.conditions.slice(0, MAX_LISTED).map((c) => `- ${safe(`${c.route}, ${c.before.viewport}, ${c.before.locale}, ${c.before.userState}`)}: ${c.passes} passed, ${c.failures} failed`)].join('\n'),
    'Posted after approval by the owner. The state of this issue was not changed.',
    idLine(f),
  ]);
}

/** Identifies a text without keeping it. Line ends and outer space do not count; GitHub may change them. */
export const textDigest = (body: string, heading = ''): Promise<string> => sha256Hex(JSON.stringify([heading.trim(), body.replace(/\r\n/g, '\n').trim()]));
