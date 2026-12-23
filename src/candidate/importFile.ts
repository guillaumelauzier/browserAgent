import { AgentError } from '../shared/types/results';
import { checkedName, checkFactInput, oneLine } from './facts';
import { DRAFT_LANGUAGES, FACT_KINDS, LIMITS, refuse, type CandidateFact, type CandidateSnapshot, type DraftLanguage, type FactInput, type FactKind } from './types';

export const CANDIDATE_EXPORT_FORMAT = 'browser-agent-candidate';
export const CANDIDATE_SCHEMA_VERSION = 1;

export type ImportRow =
  | { action: 'add' | 'duplicate'; kind: FactKind; text: string; fact: FactInput }
  /** The text is left out: it may be exactly what must not be kept. */
  | { action: 'refused'; row: number; reason: string };

const KIND_WORDS = new Map<string, FactKind>(FACT_KINDS.map((k) => [k.replace('_', ' '), k]));

const sameFact = (f: Pick<FactInput, 'kind' | 'texts'>) => JSON.stringify([f.kind, ...DRAFT_LANGUAGES.map((l) => (f.texts[l] ?? '').toLowerCase())]);

/** Raw rows: the facts of an exported profile, or one `kind: text` per line of a text file. */
function rawRows(text: string, language: DraftLanguage, today: string): unknown[] {
  if (text.trimStart().startsWith('{')) {
    let file: { format?: unknown; schemaVersion?: unknown; facts?: unknown };
    try {
      file = JSON.parse(text) as typeof file;
    } catch {
      throw refuse('The file is not valid JSON.');
    }
    if (file.format !== CANDIDATE_EXPORT_FORMAT || file.schemaVersion !== CANDIDATE_SCHEMA_VERSION || !Array.isArray(file.facts)) throw refuse('The file is not a candidate profile export of this version.');
    return file.facts;
  }
  return text.split(/\r?\n/).filter((l) => l.trim()).map((l) => {
    const m = /^\s*([a-z_ ]+?)\s*:\s*(.+)$/i.exec(l);
    // No uses: a plain line grants nothing until the owner chooses.
    return { kind: m && KIND_WORDS.get(m[1]!.toLowerCase().replace(/_/g, ' ')), texts: { [language]: m?.[2] }, effectiveDate: today, uses: [] };
  });
}

/**
 * Reads an import without writing. Every fact arrives unverified with the file
 * as its source, whatever the file says: verification is the owner's act here,
 * and the preview and the review show the uses the file asks for.
 */
export function planImport(o: { fileName: unknown; text: unknown; language: unknown; today: string; existing: readonly CandidateFact[] }): ImportRow[] {
  if (typeof o.text !== 'string' || !o.text.trim()) throw refuse('The file is empty.');
  if (o.text.length > LIMITS.importChars) throw refuse('The file is too large.');
  const language = DRAFT_LANGUAGES.find((l) => l === o.language);
  if (!language) throw refuse('Unknown language.');
  const fileName = checkedName(o.fileName, 'The file name');
  const rows = rawRows(o.text, language, o.today);
  if (rows.length > LIMITS.facts) throw refuse(`The file has more than ${LIMITS.facts} facts.`);
  const seen = new Set(o.existing.map(sameFact));
  return rows.map((raw, i) => {
    try {
      const fact = checkFactInput({ ...(raw as object), source: { kind: 'import', fileName } });
      const key = sameFact(fact);
      const action = seen.has(key) ? 'duplicate' : 'add';
      seen.add(key);
      return { action, kind: fact.kind, text: oneLine(Object.values(fact.texts)[0]), fact };
    } catch (e) {
      return { action: 'refused', row: i + 1, reason: e instanceof AgentError ? e.message : 'Not readable.' };
    }
  });
}

export function exportProfile(s: CandidateSnapshot, now: number): { name: string; json: string } {
  const bare = <T extends { profileId: string }>({ profileId: _own, ...rest }: T) => rest;
  const file = {
    format: CANDIDATE_EXPORT_FORMAT,
    schemaVersion: CANDIDATE_SCHEMA_VERSION,
    exportedAt: new Date(now).toISOString(),
    profile: { name: s.profile.name },
    facts: s.facts.map(bare),
    attachments: s.attachments.map(bare),
    drafts: s.drafts.map(bare),
  };
  return { name: `candidate-profile-${new Date(now).toISOString().slice(0, 10)}.json`, json: `${JSON.stringify(file, null, 2)}\n` };
}
