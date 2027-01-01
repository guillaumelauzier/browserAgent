/**
 * Context-aware prompt compression (#144, Live Test 02).
 *
 * A local model with a small context window (Ollama defaults to num_ctx 4096)
 * spends most of its time on prompt evaluation when a whole page is pasted
 * into the prompt. These helpers size page content to what the model can
 * actually use, removing the least useful text first. They are pure and
 * deterministic: no clock, no randomness, no I/O, and inputs are never mutated.
 */
import type { PageInspection } from '../../shared/types/results';

/**
 * Characters per token used for estimates. Tokenisers average about 4
 * characters per token on plain English prose, but page text mixes prose with
 * markup remnants, URLs, numbers, punctuation and non-English scripts, all of
 * which are denser (fewer characters per token). 3.5 errs towards
 * over-estimating, so a prompt sized with it does not overflow the context.
 */
const CHARS_PER_TOKEN = 3.5;

/** Conservative token estimate: ceil(chars / 3.5). */
export function estimateTokens(text: string): number {
  return estimateTokensForLength(text.length);
}

export function estimateTokensForLength(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** Largest number of characters whose estimate stays within `tokens`. */
function charsFor(tokens: number): number {
  return Math.max(0, Math.floor(tokens * CHARS_PER_TOKEN));
}

/** Ollama's default context window, used when the real one is unknown. */
export const DEFAULT_CONTEXT_TOKENS = 4096;

export interface PromptBudgetOptions {
  /** Model context window in tokens; defaults to 4096 (Ollama's default num_ctx) when unknown. */
  contextTokens?: number;
  /** Tokens reserved for the answer (including any reasoning). */
  maxOutputTokens: number;
  /** Everything in the prompt that is not page content (system prompt, task, tool definitions). */
  fixedText: string;
  /** Lower bound of the result; default 300. */
  floorTokens?: number;
  /** Upper bound of the result; default 6000. */
  ceilingTokens?: number;
}

/**
 * Tokens left for page content: context minus the output reserve, the fixed
 * prompt and a 10% safety margin, clamped to [floor, ceiling]. When floor and
 * ceiling conflict, the floor wins.
 */
export function promptBudget(o: PromptBudgetOptions): number {
  const ctx = o.contextTokens !== undefined && Number.isFinite(o.contextTokens) && o.contextTokens > 0 ? o.contextTokens : DEFAULT_CONTEXT_TOKENS;
  const floor = o.floorTokens ?? 300;
  const ceiling = o.ceilingTokens ?? 6000;
  const raw = Math.floor(ctx - Math.max(0, o.maxOutputTokens) - estimateTokens(o.fixedText) - Math.ceil(ctx * 0.1));
  return Math.max(floor, Math.min(ceiling, raw));
}

export interface CompressResult {
  text: string;
  /** Length of the input. */
  originalChars: number;
  /** Length of the returned text (including the omission marker, if any). */
  keptChars: number;
  /** Content characters removed by the duplicate, menu and cut stages (whitespace normalisation is not counted). */
  omittedChars: number;
  /** Stages that changed the text, in order: 'whitespace', 'duplicates', 'menus', 'cut'. */
  steps: string[];
}

/** The line inserted where the middle of the text was removed. */
export function omissionMarker(omitted: number): string {
  return `[… ${omitted} characters omitted to fit the model's context …]`;
}

function normaliseWhitespace(text: string): string {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t\f\v\u00a0]+/g, ' ').trim());
  return collapseBlankLines(lines).join('\n').trim();
}

function collapseBlankLines(lines: string[]): string[] {
  const out: string[] = [];
  for (const l of lines) {
    if (l === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
    out.push(l);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

function dropDuplicateLines(text: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const l of text.split('\n')) {
    if (l.length > 0) {
      const key = l.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(l);
  }
  return collapseBlankLines(out).join('\n');
}

const MENU_LINE_MAX = 24;
const SENTENCE_PUNCTUATION = /[.!?;:…,。！？]/;

/** A short line without sentence punctuation: a typical navigation or menu item. */
function isMenuLike(line: string): boolean {
  return line.length > 0 && line.length <= MENU_LINE_MAX && !SENTENCE_PUNCTUATION.test(line);
}

function dropMenuRuns(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!isMenuLike(line)) {
      out.push(line);
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && isMenuLike(lines[j] ?? '')) j++;
    if (j - i < 3) out.push(...lines.slice(i, j));
    i = j;
  }
  return collapseBlankLines(out).join('\n');
}

/** Keep ~75% of the budget from the start and ~25% from the end, at line boundaries where possible. */
function headTailCut(text: string, budgetChars: number): { text: string; omitted: number } {
  // Reserve room for the marker with the widest possible count, plus two newlines.
  const reserve = omissionMarker(text.length).length + 2;
  const available = budgetChars - reserve;
  if (available <= 0) return { text: omissionMarker(text.length), omitted: text.length };
  const headChars = Math.floor(available * 0.75);
  const tailChars = available - headChars;
  let head = text.slice(0, headChars);
  const lastBreak = head.lastIndexOf('\n');
  if (lastBreak >= headChars / 2) head = head.slice(0, lastBreak);
  let tail = tailChars > 0 ? text.slice(text.length - tailChars) : '';
  const firstBreak = tail.indexOf('\n');
  if (firstBreak >= 0 && firstBreak < tail.length / 2) tail = tail.slice(firstBreak + 1);
  head = head.trimEnd();
  tail = tail.trimStart();
  const omitted = text.length - head.length - tail.length;
  return { text: [head, omissionMarker(omitted), tail].filter((s) => s.length > 0).join('\n'), omitted };
}

/**
 * Fit `text` into `budgetTokens` (as measured by estimateTokens), applying
 * stages in order and stopping as soon as the text fits:
 * 1. whitespace normalisation, 2. repeated lines, 3. runs of 3+ menu-like
 * lines, 4. head/tail cut with an omission marker. Text that already fits is
 * returned unchanged. The result never exceeds the budget unless the budget is
 * smaller than the marker itself, in which case only the marker is returned.
 */
export function compressText(text: string, budgetTokens: number): CompressResult {
  const originalChars = text.length;
  const steps: string[] = [];
  const done = (out: string, omittedChars: number): CompressResult => ({ text: out, originalChars, keptChars: out.length, omittedChars, steps });
  if (text.length === 0) return done('', 0);
  const budgetChars = charsFor(budgetTokens);
  const fits = (t: string): boolean => t.length <= budgetChars;
  if (fits(text)) return done(text, 0);

  let current = normaliseWhitespace(text);
  if (current !== text) steps.push('whitespace');
  const normalisedChars = current.length;
  if (fits(current)) return done(current, 0);

  const stages: [string, (t: string) => string][] = [
    ['duplicates', dropDuplicateLines],
    ['menus', dropMenuRuns],
  ];
  for (const [name, stage] of stages) {
    const next = stage(current);
    if (next !== current) {
      steps.push(name);
      current = next;
    }
    if (fits(current)) return done(current, normalisedChars - current.length);
  }

  const removedBefore = normalisedChars - current.length;
  const cut = headTailCut(current, budgetChars);
  steps.push('cut');
  return done(cut.text, removedBefore + cut.omitted);
}

export interface FitInspectionResult {
  inspection: PageInspection;
  /** Characters removed from `text` (see CompressResult.omittedChars). */
  omittedChars: number;
  /** 'headings' / 'links' when those lists were capped, then compressText steps prefixed 'text:'. */
  steps: string[];
}

const MAX_HEADINGS = 60;
const MAX_LINKS = 40;
const LIST_SHARE = 0.4;

function renderHeader(p: PageInspection): string {
  const out = [`URL: ${p.url}`, `Title: ${p.title}`];
  if (p.lang) out.push(`Language: ${p.lang}`);
  if (p.meta) for (const [k, v] of Object.entries(p.meta)) if (v) out.push(`meta.${k}: ${v}`);
  return out.join('\n');
}

function renderLists(headings: NonNullable<PageInspection['headings']>, links: NonNullable<PageInspection['links']>): string {
  const out: string[] = [];
  if (headings.length) out.push('Headings:', ...headings.map((h) => `${'  '.repeat(Math.max(0, h.level - 1))}H${h.level} ${h.text}`));
  if (links.length) out.push(`Links (${links.length}):`, ...links.map((l) => `- ${l.text} → ${l.href}`));
  return out.join('\n');
}

/**
 * Size a page inspection to `budgetTokens`: headings are capped at 60 and
 * links at 40, then both lists are halved repeatedly while they take more than
 * ~40% of the budget; the visible text is compressed into what remains.
 * Returns a copy; the input is not mutated. `linksOmitted` grows by the links
 * dropped, and `textTruncated` is set when content was removed from the text.
 */
export function fitInspection(p: PageInspection, budgetTokens: number): FitInspectionResult {
  const steps: string[] = [];
  const origHeadings = p.headings ?? [];
  const origLinks = p.links ?? [];
  let headings = origHeadings.slice(0, MAX_HEADINGS);
  let links = origLinks.slice(0, MAX_LINKS);
  const listLimit = budgetTokens * LIST_SHARE;
  while (estimateTokens(renderLists(headings, links)) > listLimit && (headings.length > 0 || links.length > 0)) {
    headings = headings.slice(0, Math.floor(headings.length / 2));
    links = links.slice(0, Math.floor(links.length / 2));
  }
  if (headings.length < origHeadings.length) steps.push('headings');
  if (links.length < origLinks.length) steps.push('links');

  const inspection: PageInspection = { ...p };
  if (p.meta) inspection.meta = { ...p.meta };
  if (p.headings) inspection.headings = headings.map((h) => ({ ...h }));
  if (p.links) inspection.links = links.map((l) => ({ ...l }));
  const droppedLinks = origLinks.length - links.length;
  if (droppedLinks > 0) inspection.linksOmitted = (p.linksOmitted ?? 0) + droppedLinks;

  let omittedChars = 0;
  if (p.text !== undefined) {
    const used = estimateTokens(renderHeader(inspection)) + estimateTokens(renderLists(headings, links));
    const textBudget = Math.max(0, budgetTokens - used);
    const r = compressText(p.text, textBudget);
    inspection.text = r.text;
    omittedChars = r.omittedChars;
    steps.push(...r.steps.map((s) => `text:${s}`));
    if (r.omittedChars > 0) inspection.textTruncated = true;
  }
  return { inspection, omittedChars, steps };
}
