/**
 * Project setup wizard helpers (#29, #66): pure functions behind the guided
 * side-panel wizard. They classify pasted conversation links, split a "paste
 * many" block into coordinator and researcher links, and report field-level
 * problems for inline validation. The wizard still saves through the existing
 * `orchPreview` / `orchSave` routes (./configDraft.ts), which re-validate
 * everything; nothing here persists, logs or sends anything.
 *
 * Every value handled here is private owner configuration (#44). Messages
 * never repeat a conversation link; at most a provider name, a row label or
 * another project's name.
 */
import { conversationIdentity, parseDriveFileId, parseDriveFolder } from '../loop/identity';
import type { LoopPlatform } from '../loop/types';
import { newRow, type DraftRow, type ProjectDraft } from './configDraft';
import { REGISTRY_LIMITS, conversationKeyOf, projectConversationUrls, type RegistryProject, type ResearcherProvider } from './registry';

export const PROVIDER_NAME: Readonly<Record<LoopPlatform, string>> = Object.freeze({ chatgpt: 'ChatGPT', perplexity: 'Perplexity', gemini: 'Gemini' });

const KNOWN_HOSTS: Readonly<Record<string, LoopPlatform>> = Object.freeze({
  'chatgpt.com': 'chatgpt',
  'chat.openai.com': 'chatgpt',
  'www.perplexity.ai': 'perplexity',
  'perplexity.ai': 'perplexity',
  'gemini.google.com': 'gemini',
});

export type LinkClass = { ok: true; provider: LoopPlatform; key: string } | { ok: false; provider?: LoopPlatform; error: string };

/**
 * Which provider a pasted link belongs to, using the same identity rules as
 * the loop engine and the session-tab planner (../loop/identity.ts). A known
 * host whose path is not an existing conversation (a new-chat page, a
 * settings page) is refused with the provider named.
 */
export function classifyLink(raw: string): LinkClass {
  const v = raw.trim();
  if (!v) return { ok: false, error: 'Paste a conversation link.' };
  const id = conversationIdentity(v);
  if (id) return { ok: true, provider: id.platform, key: `${id.platform}:${id.key}` };
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return { ok: false, error: 'This is not a link.' };
  }
  const provider = KNOWN_HOSTS[u.hostname.toLowerCase()];
  if (!provider) return { ok: false, error: 'Not a ChatGPT, Perplexity or Gemini link.' };
  if (u.protocol !== 'https:') return { ok: false, provider, error: `${PROVIDER_NAME[provider]} links must use https.` };
  return { ok: false, provider, error: `Not an existing ${PROVIDER_NAME[provider]} conversation (new-chat pages are not accepted).` };
}

/* ------------------------------------------------------------------ */
/* Paste many                                                          */
/* ------------------------------------------------------------------ */

export const MAX_PASTE_CHARS = 200_000;
export const MAX_PASTE_LINKS = 2 * REGISTRY_LIMITS.maxPerProvider + 1;

export interface PastedLink {
  /** 1-based line of the paste. */
  line: number;
  url: string;
}

export interface PasteManySplit {
  /** The ChatGPT conversation, when exactly one was pasted. */
  coordinator?: PastedLink;
  researchers: (PastedLink & { provider: ResearcherProvider })[];
  /** Lines (or links) that were not used, with the reason. Never the link itself. */
  rejected: { line: number; reason: string }[];
}

const URL_TOKEN = /https?:\/\/[^\s<>"'`,;)\]]+/gi;

/**
 * Splits pasted text (one link per line, or several per line separated by
 * spaces or commas; bullets and numbering are ignored) and assigns each link
 * to its provider by host. Repeats of the same conversation are reported once.
 */
export function splitPasteMany(text: string): PasteManySplit {
  const out: PasteManySplit = { researchers: [], rejected: [] };
  if (text.length > MAX_PASTE_CHARS) {
    out.rejected.push({ line: 0, reason: 'The pasted text is too long.' });
    return out;
  }
  const seen = new Set<string>();
  const coordinators: PastedLink[] = [];
  let count = 0;
  for (const [i, rawLine] of text.split(/\r?\n/).entries()) {
    const line = i + 1;
    const body = rawLine.trim();
    if (!body || body.startsWith('#')) continue;
    const tokens = body.match(URL_TOKEN);
    if (!tokens) {
      out.rejected.push({ line, reason: 'No link on this line.' });
      continue;
    }
    for (const token of tokens) {
      if (++count > MAX_PASTE_LINKS) {
        out.rejected.push({ line, reason: `More than ${MAX_PASTE_LINKS} links; the rest were ignored.` });
        return finish(out, coordinators);
      }
      const c = classifyLink(token);
      if (!c.ok) {
        out.rejected.push({ line, reason: c.error });
        continue;
      }
      if (seen.has(c.key)) {
        out.rejected.push({ line, reason: 'The same conversation was pasted twice.' });
        continue;
      }
      seen.add(c.key);
      if (c.provider === 'chatgpt') coordinators.push({ line, url: token });
      else out.researchers.push({ line, url: token, provider: c.provider });
    }
  }
  return finish(out, coordinators);
}

function finish(out: PasteManySplit, coordinators: PastedLink[]): PasteManySplit {
  if (coordinators.length === 1) out.coordinator = coordinators[0]!;
  else for (const c of coordinators) out.rejected.push({ line: c.line, reason: 'Several ChatGPT links: a project has one coordinator. Paste it in the coordinator field.' });
  return out;
}

export interface PasteManyApplied {
  draft: ProjectDraft;
  /** Empty rows that received a link. */
  filled: number;
  /** Rows added because no empty row of that provider was left. */
  added: number;
  coordinatorSet: boolean;
  /** For the owner; never a link. */
  notes: string[];
}

/**
 * Puts split links into a draft: the coordinator into an empty coordinator
 * field (never over an existing one), each researcher link into the next
 * empty enabled row of its provider, then into new rows. Links already in the
 * draft are skipped. Returns a new draft; the input is not changed.
 */
export function applyPasteMany(draft: ProjectDraft, split: PasteManySplit): PasteManyApplied {
  const rows: DraftRow[] = draft.rows.map((r) => ({ ...r }));
  const notes: string[] = [];
  const inDraft = new Set([draft.coordinatorUrl, ...rows.map((r) => r.conversationUrl)].map((u) => conversationKeyOf(u)).filter((k): k is string => !!k));
  let coordinatorUrl = draft.coordinatorUrl;
  let coordinatorSet = false;
  if (split.coordinator) {
    const k = conversationKeyOf(split.coordinator.url);
    if (k && inDraft.has(k)) notes.push('The ChatGPT link is already in this project.');
    else if (draft.projectId) notes.push('The coordinator of a saved project is replaced with "Replace coordinator", not here.');
    else if (coordinatorUrl.trim()) notes.push('The coordinator field is already filled; the pasted ChatGPT link was not used.');
    else {
      coordinatorUrl = split.coordinator.url.trim();
      coordinatorSet = true;
      if (k) inDraft.add(k);
    }
  }
  let filled = 0;
  let added = 0;
  let skipped = 0;
  for (const link of split.researchers) {
    const k = conversationKeyOf(link.url);
    if (!k || inDraft.has(k)) {
      skipped++;
      continue;
    }
    inDraft.add(k);
    const empty = rows.find((r) => r.provider === link.provider && r.enabled && !r.conversationUrl.trim());
    if (empty) {
      empty.conversationUrl = link.url.trim();
      filled++;
      continue;
    }
    if (rows.filter((r) => r.provider === link.provider).length >= REGISTRY_LIMITS.maxPerProvider) {
      notes.push(`More than ${REGISTRY_LIMITS.maxPerProvider} ${PROVIDER_NAME[link.provider]} researchers; the rest were not added.`);
      continue;
    }
    rows.push({ ...newRow(link.provider, rows), conversationUrl: link.url.trim() });
    added++;
  }
  if (skipped) notes.push(`${skipped} link(s) already in this project were skipped.`);
  return { draft: { ...draft, coordinatorUrl, rows }, filled, added, coordinatorSet, notes };
}

/* ------------------------------------------------------------------ */
/* Register mapping                                                    */
/* ------------------------------------------------------------------ */

const CELLS = /^[A-Z]{1,3}[0-9]{0,7}(:[A-Z]{1,3}[0-9]{0,7})?$/;

/** A spreadsheet ID from a Google Sheets link or a bare ID. Nothing is fetched. */
export function spreadsheetIdFrom(raw: string): string | undefined {
  const v = raw.trim();
  if (!v) return undefined;
  const id = parseDriveFileId(v);
  if (!id) return undefined;
  // A link must be a spreadsheet; a bare ID is accepted as is.
  if (/^https?:/i.test(v) && !/\/spreadsheets\//.test(v)) return undefined;
  return id;
}

/** "Register", "A1:H" → "Register!A1:H"; sheet names with spaces or punctuation are quoted. */
export function registerRangeOf(sheet: string, cells: string): string {
  const s = sheet.trim();
  const c = cells.trim().toUpperCase();
  if (!s) return c;
  const quoted = /^[A-Za-z0-9_]+$/.test(s) ? s : `'${s.replace(/'/g, "''")}'`;
  return c ? `${quoted}!${c}` : quoted;
}

/** The inverse of registerRangeOf, for editing a stored range. */
export function splitRegisterRange(range: string): { sheet: string; cells: string } {
  const r = range.trim();
  const bang = r.lastIndexOf('!');
  if (bang < 0) return { sheet: '', cells: r };
  let sheet = r.slice(0, bang);
  if (sheet.startsWith("'") && sheet.endsWith("'") && sheet.length >= 2) sheet = sheet.slice(1, -1).replace(/''/g, "'");
  return { sheet, cells: r.slice(bang + 1) };
}

/* ------------------------------------------------------------------ */
/* Field-level problems                                                */
/* ------------------------------------------------------------------ */

export interface WizardLoopRef {
  id: string;
  name: string;
  /** Conversation links the loop owns while it is not linked to a pool. */
  urls: string[];
  /** The pool this loop is linked to, if any. */
  registryProjectId?: string;
}

export interface WizardContext {
  /** Every stored registry project (the one being edited is ignored). */
  projects: readonly RegistryProject[];
  /** Research loops, as the conversation owners the engine also checks. */
  loops: readonly WizardLoopRef[];
  /** The loop this pool will be linked to (its own links are not a conflict). */
  linkLoopId?: string;
  /** Report empty required fields (after the owner tried to continue). */
  showEmpty?: boolean;
}

export interface LinkProblems {
  coordinator?: string;
  /** Row index → problem. */
  rows: Record<number, string>;
}

export interface MappingProblems {
  driveFolder?: string;
  registerSpreadsheet?: string;
  registerRange?: string;
}

/**
 * Inline problems for the links step: provider host and conversation path,
 * the wrong provider for the row, the same conversation twice in the draft,
 * and a conversation already used by another project or research loop.
 */
export function linkProblems(draft: ProjectDraft, ctx: WizardContext): LinkProblems {
  const out: LinkProblems = { rows: {} };
  const owners = new Map<string, string>();
  for (const p of ctx.projects) {
    if (p.archived || p.id === draft.projectId) continue;
    for (const url of projectConversationUrls(p)) {
      const k = conversationKeyOf(url);
      if (k && !owners.has(k)) owners.set(k, `project "${p.name}"`);
    }
  }
  for (const l of ctx.loops) {
    // A loop linked to this pool, or the loop about to be linked, shares its conversations legitimately.
    if (l.id === ctx.linkLoopId || (draft.projectId && l.registryProjectId === draft.projectId)) continue;
    // A loop linked to another pool is driven by that pool's links (already above).
    if (l.registryProjectId) continue;
    for (const url of l.urls) {
      const k = conversationKeyOf(url);
      if (k && !owners.has(k)) owners.set(k, `research loop "${l.name}"`);
    }
  }
  const seen = new Map<string, string>();
  const check = (raw: string, want: LoopPlatform, who: string): string | undefined => {
    const c = classifyLink(raw);
    if (!c.ok) return c.error;
    if (c.provider !== want) return `This is a ${PROVIDER_NAME[c.provider]} link; this row is ${PROVIDER_NAME[want]}.`;
    const dup = seen.get(c.key);
    if (dup) return `The same conversation as ${dup}.`;
    seen.set(c.key, who);
    const owner = owners.get(c.key);
    if (owner) return `Already used by ${owner}. A conversation belongs to one project.`;
    return undefined;
  };
  if (draft.coordinatorUrl.trim()) {
    const p = check(draft.coordinatorUrl, 'chatgpt', 'the coordinator');
    if (p) out.coordinator = p;
  } else if (ctx.showEmpty) out.coordinator = 'Paste the ChatGPT coordinator conversation link.';
  for (const [i, r] of draft.rows.entries()) {
    if (r.conversationUrl.trim()) {
      const p = check(r.conversationUrl, r.provider, `"${r.label || `row ${i + 1}`}"`);
      if (p) out.rows[i] = p;
    } else if (r.enabled && ctx.showEmpty) out.rows[i] = 'Paste a conversation link, or disable or remove this row.';
  }
  return out;
}

export const hasLinkProblems = (p: LinkProblems) => !!p.coordinator || Object.keys(p.rows).length > 0;

/** Inline problems for the Drive and register step. `required`: linking a loop needs all three. */
export function mappingProblems(m: { driveFolder: string; registerSpreadsheet: string; registerSheet: string; registerCells: string }, required: boolean): MappingProblems {
  const out: MappingProblems = {};
  if (m.driveFolder.trim()) {
    if (!parseDriveFolder(m.driveFolder)) out.driveFolder = 'Paste a Google Drive folder link (drive.google.com/drive/folders/…) or a folder ID.';
  } else if (required) out.driveFolder = 'A research loop verifies every document in this folder: it is required to link a loop.';
  if (m.registerSpreadsheet.trim()) {
    if (!spreadsheetIdFrom(m.registerSpreadsheet)) out.registerSpreadsheet = 'Paste a Google Sheets link (docs.google.com/spreadsheets/d/…) or a spreadsheet ID.';
  } else if (required) out.registerSpreadsheet = 'The master register is required to link a loop: "Next" waits for it.';
  const cells = m.registerCells.trim().toUpperCase();
  if (m.registerSheet.length > 100 || /[!]/.test(m.registerSheet)) out.registerRange = 'The sheet name cannot contain "!" or be longer than 100 characters.';
  else if (cells && !CELLS.test(cells)) out.registerRange = 'Use cells like A1:H or A:H.';
  else if (m.registerSpreadsheet.trim() && (!m.registerSheet.trim() || !cells)) out.registerRange = 'Name the sheet and the cells of the register (for example Register and A1:H).';
  else if (!m.registerSpreadsheet.trim() && (m.registerSheet.trim() || cells)) out.registerSpreadsheet = 'Paste the register spreadsheet for this range.';
  return out;
}

export const hasMappingProblems = (p: MappingProblems) => Object.keys(p).length > 0;

/** Counts for the owner: enabled researchers per provider, disabled rows, required ones. */
export function rosterCounts(rows: readonly DraftRow[]): { perplexity: number; gemini: number; disabled: number; required: number } {
  const on = rows.filter((r) => r.enabled);
  return { perplexity: on.filter((r) => r.provider === 'perplexity').length, gemini: on.filter((r) => r.provider === 'gemini').length, disabled: rows.length - on.length, required: on.filter((r) => r.required).length };
}
