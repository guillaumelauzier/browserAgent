/**
 * The storage and export boundary of the findings model (#354). Nothing is
 * written unless it passes the redaction check again, and nothing read back is
 * trusted: findings are rebuilt from the observations that still pass.
 */
import { buildSnapshot, observationKey, type FindingSnapshot, type RedactedFinding } from './group';
import { isRedacted, restoreObservation, restoreOverride, type RedactedObservation, type RedactedOverride, type RedactionResult } from './redact';

export const SNAPSHOT_SCHEMA = 'qa-findings/1';

/**
 * The snapshot as JSON. Findings name their occurrences by run and ID instead
 * of repeating them. Throws when anything in it was not redacted, or no longer
 * passes: a private address configured since then counts too.
 */
export function serializeSnapshot(snapshot: FindingSnapshot): string {
  if (!isRedacted(snapshot)) throw new Error('This snapshot did not come from the redaction step. Restore it first.');
  for (const r of [...snapshot.observations.map(restoreObservation), ...snapshot.overrides.map(restoreOverride)]) if (!r.ok) throw new Error(`The snapshot was not exported. ${r.reason}`);
  const brief = (f: RedactedFinding) => ({ ...f, occurrences: f.occurrences.map(observationKey) });
  return JSON.stringify({
    schema: SNAPSHOT_SCHEMA,
    observations: snapshot.observations,
    overrides: snapshot.overrides,
    defects: snapshot.defects.map(brief),
    hypotheses: snapshot.hypotheses.map(brief),
    untested: snapshot.untested.map(brief),
  });
}

export type RestoredSnapshot = { ok: true; snapshot: FindingSnapshot; /** Why records were left out, one entry each. */ refused: string[] } | { ok: false; reason: string };

/** Reads a serialised snapshot. Records that fail the check are left out and counted, never passed on. */
export async function restoreSnapshot(json: string): Promise<RestoredSnapshot> {
  let stored: { schema?: unknown; observations?: unknown; overrides?: unknown } | null;
  try {
    stored = JSON.parse(json) as typeof stored;
  } catch {
    return { ok: false, reason: 'The saved findings are not valid JSON.' };
  }
  if (stored?.schema !== SNAPSHOT_SCHEMA || !Array.isArray(stored.observations) || !Array.isArray(stored.overrides)) return { ok: false, reason: 'The saved findings have an unknown format.' };
  const refused: string[] = [];
  const passed = <T>(results: RedactionResult<T>[]): T[] => results.flatMap((r) => (r.ok ? [r.value] : (refused.push(r.reason), [])));
  const observations: RedactedObservation[] = passed(stored.observations.map(restoreObservation));
  const overrides: RedactedOverride[] = passed(stored.overrides.map(restoreOverride));
  if (new Set(observations.map((o) => o.projectKey)).size > 1) return { ok: false, reason: 'The saved findings mix several projects.' };
  return { ok: true, snapshot: await buildSnapshot(observations, overrides), refused };
}
