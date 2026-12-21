import { parseDomQuery, type DomQuery } from './domQuery';

export type DomQueryRequest = DomQuery & { output?: 'json' };

// Only a whole negative assertion is rewritten. The existing parser still
// checks the literal and rejects mixed instructions and model directives.
const NEGATIVE_PAGE = /^((?:(?:verify|confirm|assert|validate|check)\s+that|verify|confirm|assert|validate)\s+(?:the|this)\s+page)\s+(?:does\s+not|doesn['’]t)\s+(show|display|contain|include)\s+(.+)$/i;
const NEGATIVE_SHOWN = /^((?:(?:verify|confirm|assert|validate|check)\s+that|verify|confirm|assert|validate)\s+.+?)\s+is\s+not\s+(visible|shown|displayed|present)[.!?]*$/i;
const JSON_SUFFIX = /\s+(?:as|in)\s+JSON\s*[.!?]*$/i;

/** Adds output format and negative text checks without changing the query grammar. */
export function parseDomQueryRequest(instruction: string): DomQueryRequest | undefined {
  const input = instruction.trim();
  if (input.length > 240 || /[\r\n]/.test(input)) return undefined;
  const json = JSON_SUFFIX.exec(input);
  const text = json ? input.slice(0, json.index) : input;
  let query = parseDomQuery(text);
  if (!query) {
    const page = NEGATIVE_PAGE.exec(text);
    const shown = NEGATIVE_SHOWN.exec(text);
    const positive = page ? `${page[1]} ${page[2]}s ${page[3]}` : shown ? `${shown[1]} is ${shown[2]}` : undefined;
    const parsed = positive && parseDomQuery(positive);
    if (parsed && parsed.kind === 'text' && parsed.assert) query = { ...parsed, absent: true };
  }
  return query && (json ? { ...query, output: 'json' } : query);
}
