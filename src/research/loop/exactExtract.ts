/**
 * Exact mode (P0 "Exact Continuous Research Loop"): reading research prompts
 * out of a coordinator reply WITHOUT changing them.
 *
 * ChatGPT is the research coordinator. BrowserAgent never writes, shortens or
 * rewrites an assignment: it finds each prompt the coordinator wrote, works
 * out which researcher conversation it is for, and hands the text over
 * byte-for-byte. Pure functions; no I/O.
 *
 * Supported shapes, in order of preference:
 *
 *  1. Structured JSON (preferred whenever present): an object with an
 *     `assignments` (or `prompts`) list whose items name a researcher
 *     (`researcher`, `session`, `researcher_id`, `agent_id`, `agent`, `target`,
 *     `to`, `assignee`) and carry the prompt (`prompt`, `text`,
 *     `instructions`, `research_prompt`). The prompt is the decoded JSON
 *     string, exactly.
 *  2. Copyable prompt blocks / markdown code blocks: every code block is one
 *     prompt. The researcher is named by the nearest label line written
 *     between the previous block and this one ("### Perplexity 01",
 *     "**Gemini 3:**", "2. P2"), else by a first line inside the block that
 *     is only a label, else by its position under a provider-only heading
 *     ("## Perplexity" followed by unlabeled blocks → Perplexity 1, 2, …).
 *  3. Sections and numbered assignments (no code block at all): a label line
 *     ("Perplexity 01:", "## Gemini 2", "1. Perplexity 01 — …") starts a
 *     section that runs until the next label line, provider heading or
 *     horizontal rule; numbered items under a provider-only heading map by
 *     their number.
 *
 * Exactness rule (documented in docs/RESEARCH-ORCHESTRATION.md):
 *  - Code blocks: the prompt is the block's content, i.e. the lines strictly
 *    between the opening and the closing fence (the fence lines and the
 *    language tag are the container, not the prompt). Blocks read from the
 *    page (`blocks`) are the `<code>` element's text, which is what the
 *    page's Copy button copies.
 *  - Then, and only then, leading and trailing BLANK LINES are removed (lines
 *    holding nothing but spaces, tabs or a carriage return). Nothing else:
 *    indentation, trailing spaces on content lines, internal blank lines,
 *    unicode, markdown and nested fences are kept as they are.
 *  - JSON prompts are the decoded string, unchanged (no trimming at all).
 *
 * Researcher references: "Perplexity 01", "Perplexity 1", "perplexity-01",
 * "Gemini #3", "Gemini researcher 2", the short "P2"/"G03" (upper case only,
 * on label lines), a roster label or a stable researcher ID. A prompt that
 * names no researcher, several, one that does not exist, one that is disabled
 * or has no conversation, or a researcher that already got another prompt in
 * the same reply is NOT dispatched: it is returned with a `problem`, and the
 * engine holds that one assignment for the owner while the others proceed.
 */
import { REGISTRY_LIMITS } from '../orchestration/registry';
import { isRecord, jsonCandidates } from '../delegation';

export type ExactProvider = 'perplexity' | 'gemini';

/** One researcher conversation the coordinator can address. */
export interface ExactRosterEntry {
  required?: boolean;
  id: string;
  provider: ExactProvider;
  /** 1-based position among this provider's researchers ("Perplexity 01" is 1). */
  ordinal: number;
  label: string;
  /** Enabled and has a conversation. */
  usable: boolean;
}

/** A code block as the page reports it (content-side `ChatInspection.codeBlocks`). */
export interface ExactCodeBlock {
  /** The `<code>` element's text: exactly what the Copy button copies. */
  text: string;
  lang?: string;
  /** Text written between the previous block (or the reply start) and this block, line by line. */
  before?: string;
}

export interface ExactReplyInput {
  /** The reply as text (the page's rendering, or markdown in tests and fixtures). */
  text: string;
  /** Code blocks read from the page, when the page reported them: preferred over fences parsed from `text`. */
  blocks?: readonly ExactCodeBlock[];
  /** Registry project already selected by the owner, when the loop is linked. */
  projectId?: string;
}

export type ExactSource = 'json' | 'code_block' | 'section' | 'numbered';

export interface ExtractedPrompt {
  /** Position in the reply, 0-based. */
  index: number;
  /** The prompt, exactly as it will be typed. */
  text: string;
  source: ExactSource;
  /** The researcher reference as written (untrusted, bounded). */
  identifier?: string;
  researcherId?: string;
  /** Why it cannot be dispatched without the owner. */
  problem?: string;
}

export interface ExactExtraction {
  format: ExactSource | 'none';
  prompts: ExtractedPrompt[];
  warnings: string[];
  /** Nothing usable at all: the whole reply waits for the owner. */
  error?: string;
}

export const EXACT_LIMITS = {
  maxPrompts: 2 * REGISTRY_LIMITS.maxPerProvider,
  maxPromptChars: 100_000,
  maxIdentifierChars: 120,
};

/* ------------------------------------------------------------------ */
/* Researcher references                                               */
/* ------------------------------------------------------------------ */

const LONG_REF = /\b(perplexity|pplx|gemini)\b[\s_#-]*(?:(?:researcher|session|agent|conversation|chat)\b[\s_#-]*)?(?:no\.?\s*)?0*(\d{1,3})\b/gi;
const SHORT_REF = /(?<![A-Za-z0-9])([PG])[-_]?0*(\d{1,2})(?![A-Za-z0-9])/g;
const PROVIDER_WORD = /\b(perplexity|pplx|gemini)\b/gi;

const providerOf = (w: string): ExactProvider => (/^g/i.test(w) ? 'gemini' : 'perplexity');
const LABEL = { perplexity: 'Perplexity', gemini: 'Gemini' } as const;

interface Ref {
  /** Stable key for de-duplication. */
  key: string;
  written: string;
  entry?: ExactRosterEntry;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Every researcher the line refers to, de-duplicated. */
export function refsIn(line: string, roster: readonly ExactRosterEntry[], opts: { short?: boolean } = {}): Ref[] {
  const out = new Map<string, Ref>();
  const add = (provider: ExactProvider, ordinal: number, written: string) => {
    const entry = roster.find((r) => r.provider === provider && r.ordinal === ordinal);
    const key = entry ? entry.id : `${provider}:${ordinal}`;
    if (!out.has(key)) out.set(key, { key, written: written.slice(0, EXACT_LIMITS.maxIdentifierChars), ...(entry && { entry }) });
  };
  for (const m of line.matchAll(LONG_REF)) add(providerOf(m[1]!), Number(m[2]), m[0]);
  if (opts.short !== false) for (const m of line.matchAll(SHORT_REF)) add(m[1] === 'G' ? 'gemini' : 'perplexity', Number(m[2]), m[0]);
  // Owner labels and stable IDs ("Market scout", "r-abc123"), whole words only.
  for (const r of roster) {
    if (out.has(r.id)) continue;
    for (const name of [r.label, r.id]) {
      if (!name || name.length < 2) continue;
      if (new RegExp(`(?<![\\w-])${escapeRe(name)}(?![\\w-])`, 'i').test(line)) {
        out.set(r.id, { key: r.id, written: name, entry: r });
        break;
      }
    }
  }
  return [...out.values()];
}

/** A line that names a provider but no particular researcher ("## Perplexity prompts"). */
function providerOnly(line: string, roster: readonly ExactRosterEntry[]): ExactProvider | undefined {
  if (refsIn(line, roster).length) return undefined;
  const words = [...new Set([...line.matchAll(PROVIDER_WORD)].map((m) => providerOf(m[1]!)))];
  return words.length === 1 ? words[0] : undefined;
}

/** Resolves a reference string from a structured assignment ("Perplexity 01", "gemini", an ID or a label). */
function resolveField(ref: string, roster: readonly ExactRosterEntry[], provider?: string): Ref[] {
  const t = ref.trim();
  const exact = roster.find((r) => r.id === t);
  if (exact) return [{ key: exact.id, written: t, entry: exact }];
  const labels = roster.filter((r) => r.label.trim().toLowerCase() === t.toLowerCase());
  if (labels.length) return labels.map(entry => ({ key: entry.id, written: t, entry }));
  const refs = refsIn(t, roster);
  if (refs.length) return refs;
  // A provider alone names its researcher only when the project has exactly one for that provider.
  const p = /^(perplexity|pplx|gemini)$/i.test(t) ? providerOf(t) : provider && /^(perplexity|gemini)$/i.test(provider) && /^\d{1,3}$/.test(t) ? (provider.toLowerCase() as ExactProvider) : undefined;
  if (p) {
    if (/^\d{1,3}$/.test(t)) return refsIn(`${p} ${t}`, roster);
    const all = roster.filter((r) => r.provider === p);
    if (all.length === 1) return [{ key: all[0]!.id, written: t, entry: all[0]! }];
    return [{ key: `${p}:?`, written: t }];
  }
  return [{ key: `?:${t}`, written: t }];
}

/* ------------------------------------------------------------------ */
/* Exactness helpers                                                   */
/* ------------------------------------------------------------------ */

/** Removes leading and trailing blank lines only (see the module comment). */
export function trimBlankLines(s: string): string {
  return s.replace(/^(?:[ \t\r]*\n)+/, '').replace(/(?:\r?\n[ \t\r]*)+$/, '').replace(/^[ \t\r]+$/, '');
}

interface Segment {
  kind: 'text' | 'block';
  text: string;
  lang?: string;
}

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;

/** Splits markdown into text and fenced code blocks (CommonMark fences: a closing fence uses the same character, at least as long). */
export function splitFences(md: string): Segment[] {
  const lines = md.split('\n');
  const out: Segment[] = [];
  let text: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = FENCE_OPEN.exec(lines[i]!.replace(/\r$/, ''));
    if (!m || (m[2]![0] === '`' && m[3]!.includes('`'))) {
      text.push(lines[i]!);
      continue;
    }
    const fence = m[2]!;
    const close = new RegExp(`^ {0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}[ \\t\\r]*$`);
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j]!)) j++;
    if (j >= lines.length) {
      // Unclosed fence: CommonMark runs it to the end of the document.
      out.push({ kind: 'text', text: text.join('\n') });
      text = [];
      out.push({ kind: 'block', text: lines.slice(i + 1).join('\n'), lang: m[3]!.trim() });
      return out;
    }
    out.push({ kind: 'text', text: text.join('\n') });
    text = [];
    out.push({ kind: 'block', text: lines.slice(i + 1, j).join('\n'), lang: m[3]!.trim() });
    i = j;
  }
  out.push({ kind: 'text', text: text.join('\n') });
  return out;
}

/* ------------------------------------------------------------------ */
/* Extraction                                                          */
/* ------------------------------------------------------------------ */

const LIST_KEYS = ['assignments', 'prompts', 'research_assignments', 'tasks'];
const PROMPT_KEYS = ['prompt', 'research_prompt', 'text', 'instructions'];
const ID_KEYS = ['researcher_id', 'agent_id', 'researcherId', 'agentId'];
const WHO_KEYS = [...ID_KEYS, 'researcher', 'researcher_session', 'session', 'assignee', 'target', 'to', 'agent'];
const NUMERIC_WHO_KEYS = ['session', 'researcher', 'number', 'index'];

const isAssignmentList = (v: unknown) => isRecord(v) && LIST_KEYS.some((k) => Array.isArray(v[k]));

export function extractExactPrompts(input: ExactReplyInput, roster: readonly ExactRosterEntry[]): ExactExtraction {
  const warnings: string[] = [];
  const text = input.text ?? '';
  const segments: Segment[] = input.blocks?.length ? pageSegments(input.blocks) : splitFences(text);
  const blocks = segments.filter((s) => s.kind === 'block');

  // 1. Structured JSON, preferred whenever present.
  const json = structured(text, blocks, input.blocks?.length ? 'page' : 'text');
  if (json.length > 1) return { format: 'none', prompts: [], warnings, error: `The reply contains ${json.length} structured assignment lists; it is not clear which one to use.` };
  if (json.length === 1) {
    if (input.projectId !== undefined && 'project_id' in json[0]! && json[0]!.project_id !== input.projectId) {
      return { format: 'json', prompts: [], warnings, error: 'The structured reply names a different project. Check the reply in the saved coordinator conversation.' };
    }
    const lists = LIST_KEYS.map(k => json[0]![k]).filter(Array.isArray) as unknown[][];
    if (lists.length !== 1) return { format: 'json', prompts: [], warnings, error: 'The structured reply contains more than one assignment list.' };
    if (lists[0]!.length > EXACT_LIMITS.maxPrompts) return { format: 'json', prompts: [], warnings, error: `The reply holds ${lists[0]!.length} prompts; at most ${EXACT_LIMITS.maxPrompts} are read from one reply.` };
    const prompts = fromJson(lists[0]!, roster, warnings);
    if (blocks.length > 1) warnings.push('Structured JSON assignments were found: the other code blocks in the reply were not read as prompts.');
    return finish('json', prompts, warnings, roster);
  }

  // 2. Copyable prompt blocks / markdown code blocks.
  if (blocks.length) return finish('code_block', fromBlocks(segments, roster), warnings, roster);

  // 3. Sections and numbered assignments.
  const sections = fromSections(text, roster);
  if (sections.length) return finish(sections.some((s) => s.source === 'numbered') ? 'numbered' : 'section', sections, warnings, roster);
  return { format: 'none', prompts: [], warnings, error: 'No research prompt was found in the coordinator reply (no structured assignments, code block or researcher section).' };
}

function pageSegments(blocks: readonly ExactCodeBlock[]): Segment[] {
  const out: Segment[] = [];
  for (const b of blocks) {
    out.push({ kind: 'text', text: b.before ?? '' });
    out.push({ kind: 'block', text: b.text, ...(b.lang && { lang: b.lang }) });
  }
  return out;
}

function tryJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

function structured(text: string, blocks: Segment[], from: 'page' | 'text'): Record<string, unknown>[] {
  const fromBlocks = blocks.map((b) => tryJson(b.text.trim())).filter(isAssignmentList) as Record<string, unknown>[];
  if (fromBlocks.length || from === 'page') return fromBlocks.length ? fromBlocks : (jsonCandidates(text.trim(), isAssignmentList) as Record<string, unknown>[]).slice(0, 2);
  return jsonCandidates(text.trim(), isAssignmentList);
}

/**
 * `number`/`index` keys that only count the list: every item of a list of two or more holds its own
 * position (from 0 or from 1). They say nothing about the researcher, so they cannot contradict its name.
 */
function listNumbering(list: readonly unknown[]): ReadonlySet<string> {
  const counts = (key: string, from: number) => list.every((item, i) => isRecord(item) && item[key] === i + from);
  return new Set(list.length > 1 ? ['number', 'index'].filter((key) => counts(key, 0) || counts(key, 1)) : []);
}

function fromJson(list: readonly unknown[], roster: readonly ExactRosterEntry[], warnings: string[]): ExtractedPrompt[] {
  const numbering = listNumbering(list);
  return list.map((item, index) => {
    if (!isRecord(item)) return { index, text: '', source: 'json' as const, problem: 'This structured assignment is not an object.' };
    const pk = PROMPT_KEYS.find((k) => typeof item[k] === 'string');
    const wk = WHO_KEYS.find((k) => typeof item[k] === 'string' && (item[k] as string).trim());
    const prompt = pk ? (item[pk] as string) : '';
    const provider = typeof item.provider === 'string' ? item.provider : undefined;
    const base: ExtractedPrompt = { index, text: prompt, source: 'json' };
    if (!pk) return { ...base, problem: 'This structured assignment has no prompt text.' };
    if (PROMPT_KEYS.some(key => typeof item[key] === 'string' && item[key] !== prompt)) return { ...base, problem: 'This structured assignment gives conflicting prompt text.' };
    if (provider && !/^(?:perplexity|gemini)$/i.test(provider)) return { ...base, problem: 'The assignment names an unsupported provider.' };
    // Every recognized destination reference must identify the same researcher.
    // In particular, picking the first alias is unsafe when the coordinator
    // returns both a name and a conflicting session number.
    const referencesAgree = (entry: ExactRosterEntry) => {
      // An empty field names nobody, and a bare provider ("Gemini") only has to be the researcher's own.
      const named = WHO_KEYS.filter(key => !ID_KEYS.includes(key) && typeof item[key] === 'string' &&
        !!(item[key] as string).trim() && (item[key] as string).trim().toLowerCase() !== entry.provider);
      const numeric = NUMERIC_WHO_KEYS.filter(key => typeof item[key] === 'number' && !numbering.has(key));
      return [...named, ...numeric].every(key => {
        const value = item[key];
        const refs = resolveField(String(value), roster, typeof value === 'number' ? (provider ?? entry.provider) : provider);
        return refs.length === 1 && refs[0]?.entry?.id === entry.id;
      });
    };
    const checkReferences = (mapped: ExtractedPrompt): ExtractedPrompt => {
      if (mapped.problem || !mapped.researcherId) return mapped;
      const entry = roster.find(r => r.id === mapped.researcherId);
      return entry && referencesAgree(entry) ? mapped : { ...mapped, problem: 'The assignment researcher references disagree.' };
    };
    const ids = ID_KEYS.filter(key => key in item);
    if (ids.length) {
      const entry = roster.find(r => r.id === item[ids[0]!]);
      if (!entry || ids.some(key => item[key] !== entry.id)) return { ...base, problem: 'The assignment must name one exact researcher ID from this project.' };
      if (provider && entry.provider !== provider.toLowerCase()) return { ...base, problem: 'The researcher ID and provider disagree.' };
      if (!referencesAgree(entry)) return { ...base, problem: 'The researcher ID and other assignment references disagree.' };
      return { ...base, identifier: entry.id, researcherId: entry.id };
    }
    if (!wk) {
      // `{ "provider": "gemini", "session": 3 }`-style numbers.
      const n = NUMERIC_WHO_KEYS.map(key => item[key]).find((v) => typeof v === 'number');
      if (provider && typeof n === 'number') return checkReferences(mapRefs(base, resolveField(String(n), roster, provider)));
      return { ...base, problem: 'This structured assignment does not name a researcher.' };
    }
    const who = item[wk] as string;
    if (who.length > EXACT_LIMITS.maxIdentifierChars) return { ...base, problem: 'The assignment researcher reference is too long.' };
    const refs = resolveField(who, roster, provider);
    if (refs.length === 1 && provider && refs[0]!.entry && refs[0]!.entry.provider !== provider.toLowerCase() && /^(perplexity|gemini)$/i.test(provider)) {
      warnings.push(`Assignment ${index + 1} names ${who} but provider "${provider}".`);
      return { ...base, identifier: who, problem: `It names ${who} but the provider "${provider}": the two disagree.` };
    }
    return checkReferences(mapRefs({ ...base, identifier: who }, refs));
  });
}

function mapRefs(p: ExtractedPrompt, refs: Ref[]): ExtractedPrompt {
  if (!refs.length) return { ...p, problem: 'No researcher is named for this prompt.' };
  if (refs.length > 1) return { ...p, identifier: p.identifier ?? refs.map((r) => r.written).join(', '), problem: `It names several researchers (${refs.map((r) => r.written).join(', ')}).` };
  const r = refs[0]!;
  const identifier = p.identifier ?? r.written;
  if (!r.entry) return { ...p, identifier, problem: `No researcher "${r.written}" in this project.` };
  return { ...p, identifier, researcherId: r.entry.id };
}

function nonEmptyLines(s: string): string[] {
  return s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/** A first line inside a block that is nothing but a label ("Perplexity 01", "To: Gemini 2"). */
function labelOnly(line: string, roster: readonly ExactRosterEntry[]): Ref[] {
  const t = line.trim().replace(/^(?:#{1,6}\s*|\*\*|__|\/\/\s*|<!--\s*)/, '').replace(/(?:\*\*|__|-->|:)\s*$/, '').trim();
  if (!t || t.length > 60) return [];
  const refs = refsIn(t, roster);
  if (refs.length !== 1) return [];
  const rest = t.replace(refs[0]!.written, '').replace(/^(?:to|for|researcher|session|prompt|assignment)\s*[:\-–—]?\s*/i, '').replace(/^[\s:\-–—#]+|[\s:\-–—]+$/g, '');
  return rest ? [] : refs;
}

function fromBlocks(segments: Segment[], roster: readonly ExactRosterEntry[]): ExtractedPrompt[] {
  const out: ExtractedPrompt[] = [];
  let provider: ExactProvider | undefined;
  const count: Record<ExactProvider, number> = { perplexity: 0, gemini: 0 };
  let ctx = '';
  for (const s of segments) {
    if (s.kind === 'text') {
      ctx = s.text;
      continue;
    }
    // The label nearest to the block, written since the previous block; a provider heading after it wins.
    let label: string | undefined;
    for (const line of nonEmptyLines(ctx)) {
      const refs = refsIn(line, roster);
      if (refs.length) label = line;
      else {
        const p = providerOnly(line, roster);
        if (p) {
          provider = p;
          count[p] = 0;
          label = undefined;
        }
      }
    }
    ctx = '';
    const base: ExtractedPrompt = { index: out.length, text: trimBlankLines(s.text), source: 'code_block' };
    if (label) {
      out.push(mapRefs(base, refsIn(label, roster)));
      continue;
    }
    const first = s.text.split('\n').find((l) => l.trim());
    const inner = first ? labelOnly(first, roster) : [];
    if (inner.length) {
      out.push(mapRefs(base, inner));
      continue;
    }
    if (provider) {
      count[provider] += 1;
      out.push(mapRefs({ ...base, identifier: `${LABEL[provider]} (block ${count[provider]} under the ${LABEL[provider]} heading)` }, refsIn(`${provider} ${count[provider]}`, roster)));
      continue;
    }
    out.push({ ...base, problem: 'No researcher is named for this prompt block.' });
  }
  return out;
}

const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/;
const NUMBERED = /^\s{0,3}(\d{1,3})[.)]\s+(.*)$/;
const RULE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
const BOLD_LINE = /^\s*(?:\*\*|__)(.+?)(?:\*\*|__)\s*:?\s*$/;

interface Open {
  refs: Ref[];
  source: ExactSource;
  lines: string[];
  identifier?: string;
}

function fromSections(text: string, roster: readonly ExactRosterEntry[]): ExtractedPrompt[] {
  const out: ExtractedPrompt[] = [];
  let cur: Open | undefined;
  let provider: ExactProvider | undefined;
  const close = () => {
    if (!cur) return;
    const base: ExtractedPrompt = { index: out.length, text: trimBlankLines(cur.lines.join('\n')), source: cur.source, ...(cur.identifier && { identifier: cur.identifier }) };
    out.push(mapRefs(base, cur.refs));
    cur = undefined;
  };
  for (const line of text.split('\n')) {
    if (RULE.test(line)) {
      close();
      continue;
    }
    const h = HEADING.exec(line);
    const b = BOLD_LINE.exec(line);
    const n = NUMBERED.exec(line);
    const headText = h ? h[2]! : b ? b[1]! : undefined;
    if (headText !== undefined) {
      const refs = refsIn(headText, roster);
      if (refs.length) {
        close();
        cur = { refs, source: 'section', lines: [] };
        continue;
      }
      const p = providerOnly(headText, roster);
      if (p) {
        close();
        provider = p;
        continue;
      }
    }
    // "Perplexity 01: …", "1. Perplexity 01 — …", "P2:" at the start of a line.
    const body = n ? n[2]! : line;
    const lead = /^\s*(?:\*\*|__)?\s*([^:\-–—]{1,60}?)\s*(?:\*\*|__)?\s*(?::|\s[-–—])\s*(.*)$/.exec(body);
    const leadRefs = lead ? labelOnly(lead[1]!, roster) : [];
    const aloneRefs = !lead ? labelOnly(body, roster) : [];
    if (leadRefs.length || aloneRefs.length) {
      close();
      const refs = leadRefs.length ? leadRefs : aloneRefs;
      cur = { refs, source: n ? 'numbered' : 'section', lines: lead && lead[2]!.trim() ? [lead[2]!] : [] };
      continue;
    }
    if (n && provider && !refsIn(n[2]!, roster).length) {
      close();
      cur = { refs: refsIn(`${provider} ${Number(n[1])}`, roster), source: 'numbered', lines: [n[2]!], identifier: `${LABEL[provider]} item ${Number(n[1])}` };
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  close();
  return out;
}

function finish(format: ExactSource, prompts: ExtractedPrompt[], warnings: string[], roster: readonly ExactRosterEntry[]): ExactExtraction {
  if (prompts.length > EXACT_LIMITS.maxPrompts) return { format, prompts: [], warnings, error: `The reply holds ${prompts.length} prompts; at most ${EXACT_LIMITS.maxPrompts} are read from one reply.` };
  const byResearcher = new Map<string, number>();
  for (const p of prompts) if (p.researcherId && !p.problem) byResearcher.set(p.researcherId, (byResearcher.get(p.researcherId) ?? 0) + 1);
  const out = prompts.map((p) => {
    if (p.problem) return p;
    if (!p.text.trim()) return { ...p, problem: 'The prompt is empty.' };
    if (p.text.length > EXACT_LIMITS.maxPromptChars) return { ...p, problem: `The prompt is longer than ${EXACT_LIMITS.maxPromptChars} characters.` };
    const r = roster.find((x) => x.id === p.researcherId)!;
    const n = byResearcher.get(r.id) ?? 0;
    if (n > 1) return { ...p, problem: `${n} prompts in this reply name ${r.label}; it is not clear which one it should get.` };
    if (!r.usable) return { ...p, problem: `${r.label} is disabled or has no conversation configured.` };
    return p;
  });
  return { format, prompts: out, warnings };
}

/** Dispatch order (owner loop steps 8–14): Perplexity 01…N, then Gemini 01…N; prompts with a problem last, in reply order. */
export function dispatchOrder(prompts: readonly ExtractedPrompt[], roster: readonly ExactRosterEntry[]): ExtractedPrompt[] {
  const rank = (p: ExtractedPrompt) => {
    const r = !p.problem && p.researcherId ? roster.find((x) => x.id === p.researcherId) : undefined;
    return r ? (r.provider === 'perplexity' ? 0 : 1000) + r.ordinal : 1_000_000 + p.index;
  };
  return [...prompts].sort((a, b) => rank(a) - rank(b));
}
