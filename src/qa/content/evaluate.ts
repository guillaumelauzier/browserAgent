/**
 * Reviews a content map for one audience (#353). Fixed rules, no model: the
 * same map and audience always give the same result. A rule that finds nothing
 * says so and cites nothing; it does not conclude that something is absent.
 */
import { ADVICE, TOPIC_ADVICE } from './advice';
import { audienceProblems } from './audience';
import { stableId, isContentMap } from './contentMap';
import type { Answer, AudienceNeed, AudienceProfile, ContentItem, ContentMap, CopyPart, Driver, Evaluation, EvaluationResult, IssueCode, Proposal, Recommendation, Topic } from './contract';
import { CONSENT, CONTINUITY, EXTRA_COST, NAMED_SOURCE, PRICE, SENSITIVE_FIELD, SHAMING, SUPERLATIVE, TOPIC_WORDS, URGENCY, VAGUE_PROOF, askOf, found, saysSomething, type Ask } from './english';
import { evaluationProblems } from './guard';

const LONG_FORM = 6;

interface Draft {
  code: IssueCode;
  item: ContentItem;
  proposal: Proposal;
  topic?: Topic;
  drivers?: Driver[];
  /** Tells apart issues of the same kind. The item is left out where only the place for new copy is meant. */
  key: string;
  cites?: readonly ContentItem[];
  rationale?: string;
  task?: string;
  /** When it differs from the usual one for this code. */
  priority?: Recommendation['priority'];
  slot?: string;
}

const copy = (...parts: CopyPart[]): Proposal => ({ kind: 'copy', parts });
const layout = (text: string): Proposal => ({ kind: 'layout', text });
const quoted = (i: ContentItem): CopyPart => ({ from: i.id, text: i.quote });

/** The page seen as sections: where the opening ends and what the main action is. */
export function outline(map: ContentMap) {
  const body = map.items.filter((i) => i.landmark !== 'header' && i.landmark !== 'nav' && i.landmark !== 'footer' && i.landmark !== 'dialog');
  const headings = body.filter((i) => i.kind === 'heading');
  const title = headings.find((h) => h.level === 1) ?? headings[0];
  const next = title && headings.find((h) => h.position > title.position);
  const opening = body.filter((i) => !next || i.position < next.position);
  // A decline is not an action to lead with.
  const ctas = body.filter((i) => i.kind === 'cta' && !SHAMING.test(i.quote));
  const main = ctas.find((c) => c.landmark !== 'form') ?? ctas[0];
  return { body, title, opening, ctas, main };
}

const wordRe = (word: string) => new RegExp(`(?<![\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}(?:e?s)?(?![\\p{L}\\p{N}])`, 'iu');

/** Items that answer a need. Menu entries, links and field names only point somewhere, so they do not count. */
function answering(body: readonly ContentItem[], need: Pick<AudienceNeed, 'topic' | 'terms'>): ContentItem[] {
  const terms = need.terms.map(wordRe);
  return body.filter((i) => {
    if (i.kind === 'nav' || i.kind === 'link' || i.kind === 'field') return false;
    if (need.topic === 'credibility') return i.proof !== undefined && i.sourced === true;
    if (need.topic === 'price' && PRICE.test(i.quote)) return true;
    if (i.kind === 'cta') return false;
    if (terms.some((t) => t.test(i.quote))) return true;
    if (need.topic === 'price' || need.topic === 'capability') return false;
    // A bare heading announces an answer; it is not one.
    return !(i.kind === 'heading' && i.quote.split(/\s+/).length < 3) && found(TOPIC_WORDS[need.topic], i.quote);
  });
}

function pageIssues(map: ContentMap, main: ContentItem | undefined): Draft[] {
  const out: Draft[] = [];
  const flag = (code: IssueCode, item: ContentItem, proposal: Proposal, more: Partial<Draft> = {}) => out.push({ code, item, proposal, key: item.id, ...more });
  const forms = new Map<number, ContentItem[]>();
  for (const i of map.items) {
    if (i.leadsSomewhere === false) flag('dead-cta', i, layout('Give the link the address of the page that its text promises.'), i === main ? {} : { priority: { level: 'medium', reason: 'It stops the visitor, though not at the main action.' } });
    if ((i.kind === 'cta' || i.kind === 'link') && SHAMING.test(i.quote)) flag('confirm-shaming', i, copy({ words: 'No thanks' }));
    if (i.field) {
      const f = i.field;
      if (f.required) forms.set(f.form, [...(forms.get(f.form) ?? []), i]);
      if (!f.labelled) flag('unlabelled-field', i, layout('Show a label above the field that stays visible while typing.'));
      if (f.preselected && CONSENT.test(i.quote)) flag('preselected-consent', i, layout('Leave the box empty until the visitor ticks it.'));
      if (f.required && !f.explained && SENSITIVE_FIELD.test(i.quote)) flag('unexplained-field', i, copy(quoted(i), { words: ' ' }, { blank: 'why you need this' }));
      continue;
    }
    if (i.kind === 'nav') continue;
    if (found(CONTINUITY, i.quote)) flag('forced-continuity', i, copy(quoted(i), { words: ' ' }, { blank: 'when you remind the visitor, and how to cancel online' }));
    if (found(URGENCY, i.quote)) flag('false-urgency', i, copy({ blank: 'the real end date, and what changes then' }));
    if (found(EXTRA_COST, i.quote)) flag('hidden-cost', i, copy(quoted(i), { words: ' ' }, { blank: 'the full amount' }));
    // What a customer says is an opinion, not a claim by the page.
    if (i.proof === 'testimonial') {
      if (!i.sourced) flag('vague-proof', i, copy(quoted(i), { words: ' — ' }, { blank: 'name and role of the person, with their permission' }), { rationale: 'The page quotes a person without saying who it is.' });
    } else if (!i.sourced && !found(NAMED_SOURCE, i.quote)) {
      if (i.proof === 'number') flag('unsourced-number', i, copy(quoted(i), { words: ' ' }, { blank: 'who measured this, when and how' }));
      if (found(VAGUE_PROOF, i.quote)) flag('vague-proof', i, copy({ blank: 'a named customer, their role and a result they agreed to publish' }));
      else if (found(SUPERLATIVE, i.quote)) flag('unsupported-superlative', i, copy({ blank: 'one fact that sets this offer apart, and where to check it' }));
    }
  }
  for (const [form, fields] of forms) {
    if (form && fields.length >= LONG_FORM) flag('long-form', fields[0]!, layout('Ask only for what the first reply needs. Ask for the rest later, or make it optional.'), { key: `form-${form}`, cites: fields });
  }
  return out;
}

/** Which requests fit a stage. Asking a question fits every stage. */
const TOO_MUCH: Record<AudienceProfile['stage'], readonly Ask[]> = { exploring: ['sign-up', 'buy'], comparing: ['buy'], ready: [] };
const TOO_LITTLE: Record<AudienceProfile['stage'], readonly Ask[]> = { exploring: [], comparing: [], ready: ['read'] };
export const fitOf = (stage: AudienceProfile['stage'], ask: Ask | undefined): 'too-much' | 'too-little' | 'fits' | 'unknown' =>
  !ask ? 'unknown' : TOO_MUCH[stage].includes(ask) ? 'too-much' : TOO_LITTLE[stage].includes(ask) ? 'too-little' : 'fits';

const REGION_CURRENCY: Record<string, RegExp> = {
  US: /\$|USD/, CA: /\$|CAD/, AU: /\$|AUD/, GB: /£|GBP/, CH: /CHF/, JP: /¥|JPY/,
  ...Object.fromEntries('AT BE DE ES FI FR GR IE IT LU NL PT'.split(' ').map((r) => [r, /€|EUR/])),
};

function audienceIssues(map: ContentMap, a: AudienceProfile, page: ReturnType<typeof outline>, lead: readonly ContentItem[]): Draft[] {
  const out: Draft[] = [];
  const { body, title, opening, ctas, main } = page;
  const anchor = main ?? title ?? map.items[0]!;
  const stage: Driver = { kind: 'stage', text: a.stage };

  if (title && !clear(title, opening)) out.push({ code: 'offer-unclear', item: title, key: '', proposal: copy({ blank: 'what you sell' }, { words: ' for ' }, { blank: 'who it is for' }), slot: 'title' });

  const needs = [...a.goals.map((n) => ({ ...n, kind: 'goal' as const })), ...a.objections.map((n) => ({ ...n, kind: 'objection' as const }))];
  needs.forEach((need, rank) => {
    const drivers: Driver[] = [{ kind: need.kind, text: need.text }];
    const advice = TOPIC_ADVICE[need.topic];
    const hits = rank === 0 ? lead : answering(body, need);
    if (!hits.length) {
      // Part of the page was not read, so the answer may be there.
      if (map.truncated) return;
      const unsourced = need.topic === 'credibility' ? body.filter((i) => i.proof && !i.sourced) : [];
      out.push({
        code: 'topic-missing', topic: need.topic, item: anchor, key: need.id, drivers,
        proposal: copy(...advice.copy),
        cites: unsourced,
        rationale: unsourced.length ? 'The claims found on this page name no source this audience could check.' : `Insufficient evidence: the rules found nothing on this page that says ${advice.label}. It may be worded in a way they do not know, or be on another page.`,
        task: advice.task,
        ...(need.kind === 'goal' ? { priority: { level: 'high' as const, reason: 'A goal of this audience has no answer here.' } } : {}),
        ...(rank === 0 ? { slot: 'opening' } : {}),
      });
    } else if (rank === 0 && !hits.some((h) => opening.includes(h))) {
      out.push({ code: 'topic-late', topic: need.topic, item: hits[0]!, key: need.id, drivers, proposal: layout('Move this into the opening section, next to the main action, or repeat it there in short.'), cites: main ? [main] : [], task: advice.task, slot: 'opening' });
    }
  });

  const fit = main ? fitOf(a.stage, askOf(main.quote)) : 'unknown';
  if (main && (fit === 'too-much' || fit === 'too-little')) {
    const better = ctas.find((c) => c !== main && c.leadsSomewhere !== false && c.landmark !== 'form' && fitOf(a.stage, askOf(c.quote)) === 'fits');
    const blank = fit === 'too-much' ? 'what a visitor can look at before deciding' : 'the first step to become a customer';
    out.push({
      code: fit === 'too-much' ? 'cta-asks-too-much' : 'cta-asks-too-little', item: main, key: '', drivers: [stage], slot: 'main-action',
      proposal: better ? copy(quoted(better)) : copy({ blank }),
      cites: better ? [better] : [],
      ...(better ? { rationale: `${ADVICE[fit === 'too-much' ? 'cta-asks-too-much' : 'cta-asks-too-little'].rationale} A better match is already on the page; put it first.` } : {}),
    });
  }

  for (const { word, instead } of a.vocabulary.avoids) {
    const re = wordRe(word);
    const item = body.find((i) => re.test(i.quote));
    const m = item && re.exec(item.quote);
    if (!item || !m) continue;
    const before = item.quote.slice(0, m.index);
    const after = item.quote.slice(m.index + m[0].length);
    const words = instead && /^\p{Lu}/u.test(m[0]) ? instead[0]!.toUpperCase() + instead.slice(1) : instead;
    const parts: CopyPart[] = [{ from: item.id, text: before }, words ? { words } : { blank: 'a plainer word' }, { from: item.id, text: after }];
    out.push({ code: 'unfamiliar-wording', item, key: word.toLowerCase(), drivers: [{ kind: 'vocabulary', text: word }], proposal: { kind: 'copy', parts: parts.filter((p) => !('from' in p) || p.text) }, slot: `word:${word.toLowerCase()}` });
  }

  const locale: Driver = { kind: 'locale', text: a.locale };
  if (!a.locale.startsWith('en')) out.push({ code: 'language-mismatch', item: title ?? anchor, key: '', drivers: [locale], proposal: layout('Offer this page in the language of this audience, and let the visitor switch.') });
  const currency = REGION_CURRENCY[a.locale.split('-')[1] ?? ''];
  const prices = body.filter((i) => /\p{N}/u.test(PRICE.exec(i.quote)?.[0] ?? ''));
  if (currency && prices.length && !prices.some((p) => currency.test(p.quote))) out.push({ code: 'currency-mismatch', item: prices[0]!, key: '', drivers: [locale], proposal: copy({ blank: 'the price in this audience’s currency' }), cites: prices.slice(1, 5) });
  return out;
}

/** Whether the opening names something concrete. */
function clear(title: ContentItem, opening: readonly ContentItem[]): boolean {
  const next = opening.find((i) => i.position > title.position && i.kind !== 'cta' && i.kind !== 'link' && i.kind !== 'field');
  return saysSomething(`${title.quote} ${next?.quote ?? ''}`);
}

function answersFor(page: ReturnType<typeof outline>, lead: readonly ContentItem[], issues: readonly Draft[]): Answer[] {
  const { body, title, opening, main } = page;
  const ids = (items: readonly ContentItem[]) => items.slice(0, 5).map((i) => i.id);
  const none = (question: Answer['question'], statement: string): Answer => ({ question, verdict: 'insufficient-evidence', statement: `Insufficient evidence: ${statement}`, cites: [] });
  const proof = body.filter((i) => i.proof);
  const sourced = proof.filter((i) => i.sourced);
  const early = lead.filter((i) => opening.includes(i));

  const offer: Answer = !title
    ? none('offer', 'no heading was found that names the offer.')
    : clear(title, opening)
      ? { question: 'offer', verdict: 'yes', statement: 'The opening names something concrete.', cites: [title.id] }
      : { question: 'offer', verdict: 'partly', statement: 'The opening is worded so generally that the offer stays vague.', cites: [title.id] };
  const relevance: Answer = !lead.length
    ? none('relevance', 'nothing was found that answers the first goal of this audience.')
    : early.length
      ? { question: 'relevance', verdict: 'yes', statement: 'The opening section speaks to the first goal of this audience.', cites: ids(early) }
      : { question: 'relevance', verdict: 'partly', statement: 'The first goal of this audience is answered, but only after the opening section.', cites: ids(lead) };
  const evidence: Answer = !proof.length
    ? none('proof', 'no customer, number, certificate or other proof was found.')
    : sourced.length
      ? { question: 'proof', verdict: 'yes', statement: 'At least one claim names a source, a person or a certificate. Whether it is true was not checked.', cites: ids(sourced) }
      : { question: 'proof', verdict: 'partly', statement: 'There are claims, but none names a source.', cites: ids(proof) };
  const friction = issues.filter((d) => ['long-form', 'unexplained-field', 'unlabelled-field'].includes(d.code)).map((d) => d.item);
  const task: Answer = !main
    ? none('task', 'no call to action was found.')
    : main.leadsSomewhere === false
      ? { question: 'task', verdict: 'no', statement: 'The main link has no usable native destination. Scripted behavior and task completion need a separate check.', cites: [main.id] }
      : friction.length
        ? { question: 'task', verdict: 'partly', statement: 'The form asks for more than it explains. Task completion needs a separate check.', cites: ids([main, ...friction]) }
        : { question: 'task', verdict: 'yes', statement: 'A main action is visible and the page review found no obstacle. Task completion needs a separate check.', cites: [main.id] };
  return [offer, relevance, evidence, task];
}

const LEVELS = ['high', 'medium', 'low'] as const;

async function finish(d: Draft, audienceId: string | undefined, position: ReadonlyMap<string, number>): Promise<Recommendation> {
  const advice = ADVICE[d.code];
  return {
    id: await stableId('qcr', [d.code, audienceId ?? '', d.topic ?? '', d.key]),
    code: d.code,
    ...(d.topic ? { topic: d.topic } : {}),
    ...(audienceId ? { audienceId } : {}),
    basis: advice.basis,
    // Not finding something is weak evidence: the rules know only some wordings.
    confidence: advice.basis === 'observed' ? 'high' : advice.basis === 'opinion' || d.code === 'topic-missing' ? 'low' : 'medium',
    priority: d.priority ?? { level: advice.level, reason: advice.urgency },
    existing: { evidenceId: d.item.id, quote: d.item.quote },
    proposal: d.proposal,
    rationale: d.rationale || advice.rationale,
    tradeoffs: advice.tradeoffs,
    breakpoints: advice.breakpoints,
    experiment: { metric: advice.metric, task: d.task || advice.task },
    drivers: d.drivers ?? [],
    ...(d.slot ? { slot: d.slot } : {}),
    cites: [...new Set([d.item, ...(d.cites ?? [])].map((i) => i.id))].sort((x, y) => position.get(x)! - position.get(y)!),
  };
}

function freeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) Object.values(Object.freeze(v)).forEach(freeze);
  return v;
}

/** Reviews the page for one audience. Throws when a rule produced something the page does not support. */
export async function evaluate(map: ContentMap, audience: AudienceProfile): Promise<EvaluationResult> {
  if (!isContentMap(map)) throw new Error('This content map was not read from a page in this session.');
  const invalid = audienceProblems(audience);
  if (invalid.length) return { ok: false, reason: 'invalid-audience', message: invalid.join(' ') };
  if (!map.items.length) return { ok: false, reason: 'empty-page', message: 'Nothing readable was found on this page.' };
  if (map.language !== 'en') return { ok: false, reason: 'language-not-supported', message: 'Not supported: the review rules read English only, and this page does not read as English.' };

  const page = outline(map);
  const lead = answering(page.body, audience.goals[0]!);
  const general = pageIssues(map, page.main);
  const position = new Map(map.items.map((i) => [i.id, i.position]));
  const recommendations = await Promise.all([...audienceIssues(map, audience, page, lead).map((d) => finish(d, audience.id, position)), ...general.map((d) => finish(d, undefined, position))]);
  recommendations.sort((a, b) => LEVELS.indexOf(a.priority.level) - LEVELS.indexOf(b.priority.level) || position.get(a.existing.evidenceId)! - position.get(b.existing.evidenceId)! || (a.id < b.id ? -1 : 1));
  const evaluation: Evaluation = freeze({
    audience: { id: audience.id, label: audience.label, ...(audience.version ? { version: audience.version } : {}) },
    answers: answersFor(page, lead, general),
    recommendations,
  });
  const problems = evaluationProblems(map, evaluation);
  if (problems.length) throw new Error(`The review was refused. ${problems.join(' ')}`);
  return { ok: true, evaluation };
}
