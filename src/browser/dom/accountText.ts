import { AgentError } from '../../shared/types/results';
import { isVisible } from './DOMInspector';

/** Longer than any account name: the selector covers more than the account. */
const MAX_TEXT = 200;

/** The text at the owner's selector (#344). Read-only. Several visible matches give no text: one of them could be content somebody else wrote. */
export function accountText(doc: Document, selector: string): { matches: number; text?: string } {
  let found: Element[];
  try {
    found = [...doc.querySelectorAll(selector)].filter(isVisible);
  } catch {
    throw new AgentError('INVALID_ACTION', 'The selector is not valid.', false);
  }
  if (found.length !== 1) return { matches: found.length };
  const el = found[0]!;
  const named = [el, ...el.querySelectorAll('img[alt], [aria-label], [title]')].flatMap((e) => ['aria-label', 'alt', 'title'].map((a) => e.getAttribute(a)));
  const text = [el.textContent, ...named].map((t) => t?.replace(/\s+/g, ' ').trim()).find(Boolean);
  return { matches: 1, ...(text && text.length <= MAX_TEXT && { text }) };
}
