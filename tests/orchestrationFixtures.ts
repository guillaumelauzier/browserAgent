/**
 * Synthetic orchestration fixtures (#28–#44). Every URL and ID here is
 * fictional: conversation keys are `fixture-…` strings and never point at a
 * real conversation, folder or spreadsheet.
 */
import { createProject, type NewResearcherInput, type RegistryProject } from '../src/research/orchestration/registry';

export const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

export const chatgptUrl = (key: string) => `https://chatgpt.com/c/fixture-${key}`;
export const perplexityUrl = (key: string) => `https://www.perplexity.ai/search/fixture-${key}`;
export const geminiUrl = (key: string, account?: number) => `https://gemini.google.com/${account !== undefined ? `u/${account}/` : ''}app/fixture-${key}`;
export const FOLDER_ID = 'fixtureFolder0001';
export const SHEET_ID = 'fixtureSheet00001';

/** Deterministic random source: "a0", "a1", … */
export function seqRandom(prefix = 'r'): () => string {
  let i = 0;
  return () => `${prefix}${(i++).toString(36).padStart(4, '0')}`;
}

export function roster(perplexity: number, gemini: number, tag = 'p'): NewResearcherInput[] {
  return [
    ...Array.from({ length: perplexity }, (_, i) => ({ provider: 'perplexity' as const, conversationUrl: perplexityUrl(`${tag}-px-${i}`), role: `Perplexity role ${i}` })),
    ...Array.from({ length: gemini }, (_, i) => ({ provider: 'gemini' as const, conversationUrl: geminiUrl(`${tag}-gm-${i}`), role: `Gemini role ${i}` })),
  ];
}

export function fixtureProject(opts: { id?: string; perplexity?: number; gemini?: number; tag?: string } = {}): RegistryProject {
  const tag = opts.tag ?? 'p';
  return createProject(
    {
      id: opts.id ?? `prj-${tag}`,
      name: `Fixture project ${tag}`,
      coordinatorUrl: chatgptUrl(`${tag}-coord-1`),
      researchers: roster(opts.perplexity ?? 4, opts.gemini ?? 4, tag),
      drive: { folderId: FOLDER_ID, registerSpreadsheetId: SHEET_ID, registerRange: 'Register!A1:H' },
    },
    T0,
    seqRandom(`${tag}x`),
  );
}
