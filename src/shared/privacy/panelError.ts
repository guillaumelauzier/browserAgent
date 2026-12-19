/**
 * Errors the side panel receives (#44 G3). The owner tends to screenshot
 * these into issues, so private conversation, Drive, Docs and Sheets URLs,
 * LinkedIn profile links and secrets are masked in the message and in every
 * string inside the details. The code, retryable flag, keys, numbers and
 * booleans are kept. Local fixture origins (127.0.0.1, localhost) and other
 * non-private URLs are kept, so errors stay actionable.
 */
import { scrubSecrets } from '../../security/credentials';
import type { ActionError } from '../types/results';
import { redactPrivate } from './redaction';

const clean = (s: string): string => scrubSecrets(redactPrivate(s));

/** Every string in `v` cleaned; structure, keys and other values kept. Bounded depth. */
export function redactStrings(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return clean(v);
  if (!v || typeof v !== 'object') return v;
  if (depth >= 8) return '[truncated]';
  if (Array.isArray(v)) return v.map((x) => redactStrings(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = redactStrings(x, depth + 1);
  return out;
}

/** A copy of `e` safe to show in the panel. Already-redacted text is left as it is. */
export function redactPanelError(e: ActionError): ActionError {
  const out: ActionError = { ...e, message: clean(e.message) };
  if (e.details) out.details = redactStrings(e.details) as Record<string, unknown>;
  return out;
}
