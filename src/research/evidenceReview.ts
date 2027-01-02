/**
 * Evidence review of a research round or wave (#62, #7): what the researchers'
 * texts say, which sources carry it, where they disagree and what is missing.
 * See docs/RESEARCH-QUALITY.md.
 *
 * Deterministic and local: no model, no network, nothing opened. It compares
 * wording, figures and links. It does not know what is true: a "possible
 * conflict" is a pair of passages to check, and a high score means well-sourced,
 * not correct. Every passage it returns is an excerpt of untrusted
 * researcher text and must be shown or sent as such.
 */
import { canonicalSourceUrl, CLAIM_STATUSES, type ClaimStatus } from './quality';
import { checkSourceUrl, sourceCandidates, type ProjectSourceState } from './sources';

export interface ReviewDocument {
  id: string;
  researcher: string;
  text: string;
  /** Links the platform returned with the answer, in order (numbered references such as [2] point into them). */
  citations?: string[];
}

/** A request without a usable answer. */
export interface MissingAnswer {
  researcher: string;
  request: string;
  reason: string;
}

export interface EvidenceReviewInput {
  documents: readonly ReviewDocument[];
  missing?: readonly MissingAnswer[];
  /** Recorded check of a source by its canonical URL (the owner's verdict or an approved page check). */
  sourceState?: (canonicalUrl: string) => ProjectSourceState | undefined;
}

export interface ReviewedSource {
  /** Identity of the page: scheme, "www.", tracking parameters and trailing slash do not count. */
  canonicalUrl: string;
  /** Every address it was cited under. More than one: the same page counted once. */
  urls: string[];
  citedBy: string[];
  state: ProjectSourceState;
}

export type EvidenceGrade = 'strong' | 'moderate' | 'weak' | 'none';

export interface ReviewedClaim {
  id: string;
  /** Excerpt without its links and formatting (untrusted). */
  text: string;
  /** Who states it: `documentId` and researcher, so each passage can be traced back. */
  statedBy: { documentId: string; researcher: string }[];
  sources: string[];
  status: ClaimStatus;
  /** 0 to 100: how well it is sourced (see `scoreClaim`), not how likely it is to be true. */
  score: number;
  grade: EvidenceGrade;
}

export interface PossibleConflict {
  a: string;
  b: string;
  kind: 'figure' | 'negation';
  /** `same`: the passages otherwise use the same words. `similar`: one of them has one more word, so they may be about different things. */
  wording: 'same' | 'similar';
}

export type GapKind = 'unanswered' | 'conflict' | 'disputed_source' | 'no_sources' | 'unsourced_figure' | 'single_source';

export interface KnowledgeGap {
  kind: GapKind;
  message: string;
  /** A self-contained question that would close the gap. */
  followUp: string;
  claimIds: string[];
}

export interface EvidenceReview {
  claims: ReviewedClaim[];
  sources: ReviewedSource[];
  conflicts: PossibleConflict[];
  /** Most important first. */
  gaps: KnowledgeGap[];
  /** Something was left out because of a limit below. */
  truncated: boolean;
}

export const REVIEW_LIMITS = { maxTextChars: 400_000, maxClaims: 400, minClaimChars: 20, maxClaimChars: 400, maxConflicts: 20 } as const;

/* ------------------------------------------------------------------ */
/* Statements                                                          */
/* ------------------------------------------------------------------ */

const URL_RE = /https?:\/\/[^\s<>()[\]{}"'`]+/g;
const trimUrl = (s: string) => s.replace(/[.,;:!?*_~]+$/, '');
/** "[3]: https://…", "3. https://…", "[3] Title https://…": one entry of a source list. */
const REFERENCE_LINE = /^\s*(?:[-*]\s+)?\[?\^?(\d{1,3})(?:\]|[.)])\s*:?\s*(?:[^\n]*?)(https?:\/\/\S+)\s*$/;
const REFERENCE_MARK = /\[\^?(\d{1,3})\]/g;

interface Statement {
  text: string;
  documentId: string;
  researcher: string;
  urls: string[];
  /** No figure, link or negation: only compared with a passage that denies it. */
  plain: boolean;
}

/** Longer lines and sentences are not statements; the bound also keeps the patterns below linear. */
const MAX_LINE = 20_000;
const MAX_SENTENCE = 3_000;

function usable(raw: string): string | undefined {
  const c = checkSourceUrl(trimUrl(raw));
  return c.ok ? c.url : undefined;
}

/** Ends of sentences, without splitting "4.2", "e.g." or "U.S. market". */
function sentences(line: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (const m of line.matchAll(/[.!?](?:["')\]\u201d]|\[\^?\d{1,3}\])*\s+(?=["'([\u201c]?[\p{Lu}\d])/gu)) {
    const before = line.slice(start, m.index);
    if (/(?:\b(?:e\.g|i\.e|vs|approx|no|fig|al|inc|ltd|corp|dr|mr|mrs|ms|st)|\b\p{Lu})$/iu.test(before) && !/\p{Ll}{3,}$/u.test(before)) continue;
    const end = m.index + m[0].length;
    out.push(line.slice(start, end).trim());
    start = end;
  }
  out.push(line.slice(start).trim());
  return out.filter(Boolean);
}

function statementsOf(doc: ReviewDocument): { statements: Statement[]; truncated: boolean } {
  const text = doc.text.slice(0, REVIEW_LIMITS.maxTextChars).replace(/```[\s\S]*?(?:```|$)/g, '\n');
  const lines = text.split(/\r?\n/);
  const numbered = new Map<number, string>();
  (doc.citations ?? []).forEach((c, i) => numbered.set(i + 1, c));
  const listed = new Set<number>();
  lines.forEach((l, i) => {
    const m = l.length > MAX_SENTENCE ? null : REFERENCE_LINE.exec(l);
    // A source list entry is mostly its link; a numbered finding that ends with a link is a statement.
    if (!m || l.replace(URL_RE, '').trim().length > 120 || figuresOf(l.replace(URL_RE, '').replace(/^\s*\[?\^?\d+[\].)]/, '')).some((f) => f.unit)) return;
    numbered.set(Number(m[1]), m[2]!);
    listed.add(i);
  });
  const statements: Statement[] = [];
  lines.forEach((l, i) => {
    if (l.length > MAX_LINE || listed.has(i) || /^\s*(?:#{1,6}\s|\|?\s*:?-{3,})/.test(l)) return;
    for (const s of sentences(l.replace(/^\s*(?:>\s*)*(?:[-*\u2022]\s+|\d{1,3}[.)]\s+)?/, ''))) {
      if (s.length > MAX_SENTENCE) continue;
      const urls = [...(s.match(URL_RE) ?? []), ...[...s.matchAll(REFERENCE_MARK)].flatMap((m) => numbered.get(Number(m[1])) ?? [])].flatMap((u) => usable(u) ?? []);
      // "([title](address))" is a citation, not part of the statement.
      const words = s.replace(/\(\s*(?:\[[^\]]*\]\(https?:\/\/[^)\s]*\)[\s,;]*)+\)/g, '').replace(/\]\(https?:\/\/[^)\s]*\)/g, ']').replace(URL_RE, '').replace(REFERENCE_MARK, '').replace(/[*_`]+/g, '').replace(/\[([^\]]*)\]/g, '$1').replace(/\(\s*\)/g, '').replace(/\s+(?=[.,;:!?)])/g, '').replace(/\s+/g, ' ').trim();
      if (words.length < REVIEW_LIMITS.minClaimChars || words.length > REVIEW_LIMITS.maxClaimChars || words.endsWith('?') || words.endsWith(':')) continue;
      statements.push({ text: words, documentId: doc.id, researcher: doc.researcher, urls: [...new Set(urls)], plain: !urls.length && !figuresOf(words).length && !NEGATION.test(words) });
    }
  });
  return { statements, truncated: doc.text.length > REVIEW_LIMITS.maxTextChars };
}

/* ------------------------------------------------------------------ */
/* Comparison                                                          */
/* ------------------------------------------------------------------ */

interface Figure {
  value: number;
  /** '' for a plain number. */
  unit: string;
}

const SCALE: Record<string, number> = { thousand: 1e3, k: 1e3, million: 1e6, m: 1e6, mn: 1e6, billion: 1e9, bn: 1e9, b: 1e9, trillion: 1e12, tn: 1e12 };
const CURRENCY: Record<string, string> = { $: 'usd', '\u20ac': 'eur', '\u00a3': 'gbp', usd: 'usd', eur: 'eur', gbp: 'gbp', chf: 'chf' };
const FIGURE = /(?<![\p{L}\d.,-])(?:(us\$|[$\u20ac\u00a3]|(?:usd|eur|gbp|chf)\s))?\s?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?![\d,]*\d)(?:\s?(%|percent(?:age points)?\b|per cent\b|thousand\b|million\b|billion\b|trillion\b|bn\b|mn\b|tn\b|[kmb]\b))?(?:\s?(usd|eur|gbp|chf|dollars|euros)\b)?/giu;
const YEAR = /^(?:19|20)\d{2}$/;

/** The quantities in a passage; years are qualifiers, not quantities. */
function figuresOf(s: string): Figure[] {
  const out: Figure[] = [];
  for (const m of s.matchAll(FIGURE)) {
    const [, pre, digits, scale, post] = m;
    if (!pre && !scale && !post && YEAR.test(digits!)) continue;
    const c = (pre ?? post ?? '').trim().toLowerCase().replace('us$', '$').replace('dollars', 'usd').replace('euros', 'eur');
    const suffix = (scale ?? '').toLowerCase();
    const percent = suffix.startsWith('%') || suffix.startsWith('per');
    out.push({ value: Number(digits!.replace(/,/g, '')) * (percent ? 1 : (SCALE[suffix] ?? 1)), unit: percent ? '%' : (CURRENCY[c] ?? '') });
  }
  return out;
}

const NEGATION = /\b(?:not|no longer|never|cannot|without|n't)\b|n't\b/i;
/** Words that do not say what a passage is about. */
const IGNORED = new Set(
  'a an the of in on at to for by with from and or as is are was were be been being it its this that these those has have had will would can could may might about around approximately roughly nearly almost some estimated estimates estimate reached reaches reach stood stands worth valued totaled totalled total amounted amounts equals equal according reported reports report says said found shows showed also still currently not no longer never cannot without do does did percent usd eur gbp chf dollars euros thousand million billion trillion bn mn tn k m b us there which when then than so'.split(' '),
);

interface Subject {
  words: Set<string>;
  years: string;
}

function subjectOf(s: string): Subject {
  const years = [...new Set(s.match(/\b(?:19|20)\d{2}\b/g) ?? [])].sort().join(',');
  const words = s
    .toLowerCase()
    .normalize('NFKC')
    .replace(FIGURE, ' ')
    .replace(/n['\u2019]t\b/g, ' ')
    .match(/\p{L}[\p{L}\p{N}-]*|\bq[1-4]\b/gu);
  return { words: new Set((words ?? []).filter((w) => !IGNORED.has(w)).map((w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))), years };
}

/** Same subject: the same words, or one more word on one side. Undefined: not comparable. */
function sameSubject(a: Subject, b: Subject): 'same' | 'similar' | undefined {
  if (a.years !== b.years) return undefined;
  const [small, large] = a.words.size <= b.words.size ? [a.words, b.words] : [b.words, a.words];
  if (small.size < 2 || large.size - small.size > 1) return undefined;
  for (const w of small) if (!large.has(w)) return undefined;
  if (large.size === small.size) return 'same';
  return small.size >= 4 ? 'similar' : undefined;
}

const differs = (a: number, b: number) => Math.abs(a - b) > 0.02 * Math.max(Math.abs(a), Math.abs(b));

/* ------------------------------------------------------------------ */
/* Scoring                                                             */
/* ------------------------------------------------------------------ */

const SECOND_LEVEL = new Set(['co', 'com', 'ac', 'gov', 'org', 'net', 'edu']);

/** The organisation behind an address, as far as the host name shows it: news.example.com and example.com are one site. */
export function siteOf(url: string): string {
  const parts = new URL(url).hostname.toLowerCase().split('.');
  if (/^[\d.]+$/.test(parts.join('.')) || parts.length <= 2) return parts.join('.');
  return parts.slice(parts.at(-1)!.length === 2 && SECOND_LEVEL.has(parts.at(-2)!) ? -3 : -2).join('.');
}

/**
 * How well a passage is sourced. Points: 40 for one site, 60 for two, 70 for
 * three or more (several pages of one site are one site); 20 when a source was
 * checked and found to contain what is quoted; 10 when another researcher
 * states the same. Disputed sources do not count as sources. A possible conflict
 * caps the score at 20, because one of the two passages is wrong or they are
 * about different things.
 */
export function scoreClaim(c: { sites: number; verified: boolean; researchers: number; conflict: boolean }): { score: number; grade: EvidenceGrade } {
  if (!c.sites) return { score: 0, grade: 'none' };
  const base = (c.sites >= 3 ? 70 : c.sites === 2 ? 60 : 40) + (c.verified ? 20 : 0) + (c.researchers > 1 ? 10 : 0);
  const score = c.conflict ? Math.min(20, base) : base;
  return { score, grade: score >= 70 ? 'strong' : score >= 50 ? 'moderate' : 'weak' };
}

/* ------------------------------------------------------------------ */
/* Review                                                              */
/* ------------------------------------------------------------------ */

const GAP_ORDER: GapKind[] = ['unanswered', 'conflict', 'disputed_source', 'no_sources', 'unsourced_figure', 'single_source'];
const quoted = (s: string) => `"${s.replace(/"/g, "'")}"`;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}\u2026` : s);

export function reviewEvidence(input: EvidenceReviewInput): EvidenceReview {
  const sources = new Map<string, ReviewedSource>();
  const identity = (url: string) => {
    const c = canonicalSourceUrl(url);
    return c.ok ? c.url : url;
  };
  const stateOf = (url: string): ProjectSourceState => input.sourceState?.(url) ?? 'unverified';
  let truncated = false;
  const statements: Statement[] = [];
  for (const d of input.documents) {
    for (const s of sourceCandidates({ text: d.text.slice(0, REVIEW_LIMITS.maxTextChars), ...(d.citations && { citations: d.citations }) })) {
      const url = usable(s.raw);
      if (!url) continue;
      const page = identity(url);
      const e = sources.get(page) ?? { canonicalUrl: page, urls: [], citedBy: [], state: 'unverified' as const };
      if (!e.urls.includes(url)) {
        e.urls.push(url);
        const st = stateOf(url);
        // The worst recorded verdict of any spelling counts.
        const rank: ProjectSourceState[] = ['unverified', 'verified', 'stale', 'disputed'];
        if (rank.indexOf(st) > rank.indexOf(e.state)) e.state = st;
      }
      if (!e.citedBy.includes(d.researcher)) e.citedBy.push(d.researcher);
      sources.set(page, e);
    }
    const r = statementsOf(d);
    truncated ||= r.truncated;
    statements.push(...r.statements);
  }
  const key = (x: Subject) => `${[...x.words].sort().join(' ')}|${x.years}`;
  const denied = new Set(statements.filter((s) => NEGATION.test(s.text)).map((s) => key(subjectOf(s.text))));
  const compared = statements.filter((s) => !s.plain || (denied.size > 0 && denied.has(key(subjectOf(s.text)))));
  if (compared.length > REVIEW_LIMITS.maxClaims) {
    truncated = true;
    compared.length = REVIEW_LIMITS.maxClaims;
  }

  // The same passage from several researchers is one claim with several origins.
  interface Work {
    claim: ReviewedClaim;
    subject: Subject;
    figures: Figure[];
    negated: boolean;
  }
  const work: Work[] = [];
  const byText = new Map<string, Work>();
  for (const s of compared) {
    const subject = subjectOf(s.text);
    const figures = figuresOf(s.text);
    const negated = NEGATION.test(s.text);
    const same = `${key(subject)}|${figures.map((f) => `${f.value}${f.unit}`).join(',')}|${negated}`;
    const known = byText.get(same);
    const w = known ?? { claim: { id: `c${work.length + 1}`, text: s.text, statedBy: [], sources: [], status: 'unresolved' as const, score: 0, grade: 'none' as const }, subject, figures, negated };
    if (!known) {
      byText.set(same, w);
      work.push(w);
    }
    if (!w.claim.statedBy.some((x) => x.documentId === s.documentId)) w.claim.statedBy.push({ documentId: s.documentId, researcher: s.researcher });
    for (const u of s.urls.map(identity)) if (!w.claim.sources.includes(u)) w.claim.sources.push(u);
  }

  const conflicts: PossibleConflict[] = [];
  for (let i = 0; i < work.length; i++) {
    for (let j = i + 1; j < work.length; j++) {
      const a = work[i]!;
      const b = work[j]!;
      // Passages with several quantities are not compared: which figure answers which is not known.
      const comparable = a.figures.length === 1 && b.figures.length === 1 && a.figures[0]!.unit === b.figures[0]!.unit && a.negated === b.negated && differs(a.figures[0]!.value, b.figures[0]!.value);
      const opposite = a.negated !== b.negated && a.figures.length === b.figures.length && a.figures.every((f, k) => f.unit === b.figures[k]!.unit && !differs(f.value, b.figures[k]!.value));
      if (!comparable && !opposite) continue;
      const wording = sameSubject(a.subject, b.subject);
      // A negation with one more word usually qualifies the statement rather than denying it.
      if (!wording || (opposite && (wording !== 'same' || a.subject.words.size < 3))) continue;
      if (conflicts.length >= REVIEW_LIMITS.maxConflicts) truncated = true;
      else conflicts.push({ a: a.claim.id, b: b.claim.id, kind: comparable ? 'figure' : 'negation', wording });
    }
  }
  const inConflict = new Set(conflicts.flatMap((c) => [c.a, c.b]));

  for (const { claim } of work) {
    const all = claim.sources.map((u) => sources.get(u)!);
    const good = all.filter((s) => s.state !== 'disputed');
    const sites = new Set(good.map((s) => siteOf(s.canonicalUrl))).size;
    Object.assign(claim, scoreClaim({ sites, verified: good.some((s) => s.state === 'verified'), researchers: new Set(claim.statedBy.map((x) => x.researcher)).size, conflict: inConflict.has(claim.id) }));
    claim.status = inConflict.has(claim.id) ? 'conflicting' : !sites ? 'unsupported' : good.every((s) => s.state === 'stale') ? 'stale_source' : sites >= 2 || good.some((s) => s.state === 'verified') ? 'supported' : 'unresolved';
  }

  const byId = new Map(work.map((w) => [w.claim.id, w]));
  const gaps: KnowledgeGap[] = [];
  for (const m of input.missing ?? []) gaps.push({ kind: 'unanswered', message: `${m.researcher} did not answer: ${m.reason}`, followUp: m.request, claimIds: [] });
  for (const c of conflicts) {
    const [a, b] = [byId.get(c.a)!.claim, byId.get(c.b)!.claim];
    const who = (x: ReviewedClaim) => x.statedBy.map((s) => s.researcher).join(', ');
    gaps.push({
      kind: 'conflict',
      message: `${who(a)}: ${quoted(a.text)} ${who(b)}: ${quoted(b.text)}${c.wording === 'similar' ? ' They may be about different things.' : ''}`,
      followUp: `Two findings may disagree: ${quoted(a.text)} and ${quoted(b.text)} Check primary sources. Say whether both are about the same thing, which one is right, and why they differ (date, scope, definition or error). Give a link for each figure.`,
      claimIds: [a.id, b.id],
    });
  }
  for (const s of sources.values()) {
    if (s.state !== 'disputed') continue;
    const claims = work.filter((w) => w.claim.sources.includes(s.canonicalUrl)).map((w) => w.claim);
    gaps.push({
      kind: 'disputed_source',
      message: `The source ${s.canonicalUrl} was checked and disputed.`,
      followUp: claims.length ? `The source ${s.canonicalUrl} did not confirm this finding: ${quoted(claims[0]!.text)} Find another primary source that confirms or refutes it, with a link.` : `The source ${s.canonicalUrl} could not be confirmed. Find another source for what it was cited for, with a link.`,
      claimIds: claims.map((c) => c.id),
    });
  }
  for (const d of input.documents) {
    if (!d.text.trim() || [...sources.values()].some((s) => s.citedBy.includes(d.researcher))) continue;
    gaps.push({ kind: 'no_sources', message: `The answer of ${d.researcher} contains no readable source address.`, followUp: 'Give the full web address of the source for each main finding of your last answer, and mark any finding you cannot source.', claimIds: [] });
  }
  const silent = new Set(gaps.filter((g) => g.kind === 'no_sources').map((g) => g.message));
  for (const { claim, figures } of work) {
    if (!figures.length || inConflict.has(claim.id)) continue;
    const sole = claim.statedBy.every((x) => silent.has(`The answer of ${x.researcher} contains no readable source address.`));
    if (claim.status === 'unsupported' && !claim.sources.length && !sole) gaps.push({ kind: 'unsourced_figure', message: `No source next to: ${quoted(claim.text)}`, followUp: `Find a primary source, with its link, that confirms or corrects this figure: ${quoted(claim.text)}`, claimIds: [claim.id] });
    else if (claim.status === 'unresolved') gaps.push({ kind: 'single_source', message: `One site only (${siteOf(claim.sources[0]!)}): ${quoted(claim.text)}`, followUp: `Find a second, independent source, not ${siteOf(claim.sources[0]!)}, that confirms or corrects this figure: ${quoted(claim.text)}`, claimIds: [claim.id] });
  }
  gaps.sort((a, b) => GAP_ORDER.indexOf(a.kind) - GAP_ORDER.indexOf(b.kind));
  return { claims: work.map((w) => w.claim), sources: [...sources.values()], conflicts, gaps, truncated };
}

/** Links in the coordinator's report that no researcher returned: nobody in this project is recorded as having read them. */
export function unknownReportSources(report: string, documents: readonly ReviewDocument[]): string[] {
  const key = (raw: string) => {
    const url = usable(raw);
    const c = url ? canonicalSourceUrl(url) : undefined;
    return c?.ok ? c.url : undefined;
  };
  const known = new Set(documents.flatMap((d) => sourceCandidates({ text: d.text, ...(d.citations && { citations: d.citations }) }).flatMap((s) => key(s.raw) ?? [])));
  return [...new Set((report.match(URL_RE) ?? []).flatMap((u) => key(u) ?? []))].filter((u) => !known.has(u));
}

/* ------------------------------------------------------------------ */
/* Text                                                                */
/* ------------------------------------------------------------------ */

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Counts only: safe to show anywhere (no researcher text). */
export function reviewCounts(r: EvidenceReview): string {
  const merged = r.sources.filter((s) => s.urls.length > 1).length;
  const shared = r.sources.filter((s) => s.citedBy.length > 1).length;
  return [
    `${plural(r.claims.length, 'statement')} compared (${CLAIM_STATUSES.map((s) => `${s === 'unresolved' ? 'one site only' : s === 'stale_source' ? 'old check' : s === 'unsupported' ? 'no source' : s === 'supported' ? 'two or more sites, or checked' : 'possible conflict'} ${r.claims.filter((c) => c.status === s).length}`).join(', ')})`,
    `${plural(r.sources.length, 'source page')}; ${merged} cited under several addresses and counted once; ${shared} cited by more than one researcher`,
    plural(r.conflicts.length, 'possible conflict'),
    plural(r.gaps.length, 'open point'),
  ].join('\n');
}

/** The open points, most important first. Contains researcher text: quote it or put it in an untrusted block. */
export function gapLines(r: EvidenceReview, max = 10): string[] {
  const out = r.gaps.slice(0, max).map((g) => clip(g.message.replace(/\s+/g, ' ').trim(), 900));
  if (r.gaps.length > max) out.push(`(${r.gaps.length - max} more)`);
  return out;
}

/** Suggested questions for the next round, most important first, without repeats. */
export function followUpQuestions(r: EvidenceReview, max = 10): string[] {
  return [...new Set(r.gaps.map((g) => g.followUp.trim()).filter(Boolean))].slice(0, max);
}
