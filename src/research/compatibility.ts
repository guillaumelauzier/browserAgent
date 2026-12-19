/**
 * Provider compatibility matrix (issue #55). See docs/PROVIDER-COMPATIBILITY.md.
 *
 * docs/provider-compatibility.json is the source of truth: one entry per
 * provider capability, with the evidence that backs it (a fixture or test,
 * the commit it was observed passing at, and the date). The status shown to
 * people is computed, never typed:
 *
 *  - no evidence                          → unknown (whatever was claimed)
 *  - any evidence recorded as failing     → failing
 *  - newest passing evidence too old      → stale
 *  - otherwise                            → the claimed status
 *
 * Live status is separate: only passing evidence of kind `live` can make it
 * `verified`; fixtures never do. Pure functions; no network, no clock.
 */

export const CLAIMED_STATUSES = ['supported', 'partial', 'unsupported', 'proposed'] as const;
export type ClaimedStatus = (typeof CLAIMED_STATUSES)[number];
export type EffectiveStatus = ClaimedStatus | 'unknown' | 'stale' | 'failing';
export const LIVE_STATUSES = ['unknown', 'not-verified', 'verified'] as const;
export type LiveStatus = (typeof LIVE_STATUSES)[number];
export const EVIDENCE_KINDS = ['unit', 'integration', 'e2e', 'live'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export interface CompatEvidence {
  kind: EvidenceKind;
  /** Repository path of the fixture or test file. */
  path: string;
  /** A substring of the test name, as written in the file. */
  test: string;
  /** Full commit SHA the result was observed at. */
  sha: string;
  /** Observation date, YYYY-MM-DD (UTC). */
  date: string;
  result: 'pass' | 'fail';
}

export interface CompatEntry {
  id: string;
  provider: string;
  /** Which interface the capability uses (consumer web UI, official API, …) and what pins it. */
  interface: string;
  /** Date of the last change to the interface description this build relies on (e.g. the selector profile), YYYY-MM-DD. Not a live observation. */
  interfaceDate?: string;
  capability: string;
  claimedStatus: ClaimedStatus;
  evidence: CompatEvidence[];
  liveStatus: LiveStatus;
  /** What would break this capability if the provider changes, and where to update it. */
  selectorDrift: string;
  issues: number[];
}

export interface CompatMatrix {
  schemaVersion: 1;
  /** The date the rendered table's effective statuses are computed for. */
  asOf: string;
  policy: { maxEvidenceAgeDays: number };
  entries: CompatEntry[];
}

export interface EffectiveResult {
  status: EffectiveStatus;
  live: LiveStatus;
  /** The newest passing evidence date, if any. */
  newest?: string;
  reasons: string[];
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const dayOf = (d: string) => Date.parse(`${d}T00:00:00Z`);

/** The status a capability has at `now` under the matrix policy. */
export function effectiveStatus(entry: Pick<CompatEntry, 'claimedStatus' | 'evidence' | 'liveStatus'>, opts: { now: number; maxEvidenceAgeDays: number }): EffectiveResult {
  const reasons: string[] = [];
  const passing = entry.evidence.filter((e) => e.result === 'pass' && DATE.test(e.date));
  const newest = passing.map((e) => e.date).sort().at(-1);
  const liveOk = entry.evidence.some((e) => e.kind === 'live' && e.result === 'pass');
  let live: LiveStatus = entry.liveStatus;
  if (live === 'verified' && !liveOk) {
    live = 'not-verified';
    reasons.push('Live status claimed verified without passing live evidence.');
  }
  let status: EffectiveStatus;
  if (!entry.evidence.length) {
    status = entry.claimedStatus === 'unsupported' ? 'unsupported' : 'unknown';
    if (status === 'unknown') reasons.push('No evidence recorded.');
  } else if (entry.evidence.some((e) => e.result === 'fail')) {
    status = 'failing';
    reasons.push('A recorded fixture or test fails.');
  } else if (!newest) {
    status = 'unknown';
    reasons.push('No dated passing evidence.');
  } else if (opts.now - dayOf(newest) > opts.maxEvidenceAgeDays * DAY_MS) {
    status = 'stale';
    reasons.push(`Newest evidence (${newest}) is older than ${opts.maxEvidenceAgeDays} days.`);
  } else {
    status = entry.claimedStatus;
  }
  return { status, live, ...(newest && { newest }), reasons };
}

/** Structural problems in the matrix file (empty when valid). */
export function validateMatrix(m: CompatMatrix): string[] {
  const errors: string[] = [];
  if (m.schemaVersion !== 1) errors.push(`Unsupported schemaVersion ${String(m.schemaVersion)}.`);
  if (!DATE.test(m.asOf)) errors.push('asOf must be YYYY-MM-DD.');
  if (!(m.policy?.maxEvidenceAgeDays > 0)) errors.push('policy.maxEvidenceAgeDays must be positive.');
  const ids = new Set<string>();
  for (const e of m.entries) {
    const at = `Entry ${e.id}`;
    if (ids.has(e.id)) errors.push(`${at}: duplicate id.`);
    ids.add(e.id);
    if (!(CLAIMED_STATUSES as readonly string[]).includes(e.claimedStatus)) errors.push(`${at}: unknown claimedStatus.`);
    if (!(LIVE_STATUSES as readonly string[]).includes(e.liveStatus)) errors.push(`${at}: unknown liveStatus.`);
    if (e.interfaceDate !== undefined && !DATE.test(e.interfaceDate)) errors.push(`${at}: interfaceDate must be YYYY-MM-DD.`);
    if ((e.claimedStatus === 'supported' || e.claimedStatus === 'partial') && !e.evidence.some((x) => x.result === 'pass' && DATE.test(x.date))) errors.push(`${at}: ${e.claimedStatus} without dated passing evidence.`);
    if (!e.selectorDrift.trim()) errors.push(`${at}: selectorDrift note is empty.`);
    for (const x of e.evidence) {
      if (!(EVIDENCE_KINDS as readonly string[]).includes(x.kind)) errors.push(`${at}: unknown evidence kind ${x.kind}.`);
      if (!/^[0-9a-f]{40}$/.test(x.sha)) errors.push(`${at}: evidence sha must be a full 40-character commit SHA.`);
      if (!DATE.test(x.date)) errors.push(`${at}: evidence date must be YYYY-MM-DD.`);
      if (x.result !== 'pass' && x.result !== 'fail') errors.push(`${at}: evidence result must be pass or fail.`);
    }
  }
  return errors;
}

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

/** The Markdown table kept in docs/PROVIDER-COMPATIBILITY.md, statuses computed as of `m.asOf`. */
export function renderCompatibilityTable(m: CompatMatrix): string {
  const now = dayOf(m.asOf);
  const rows = m.entries.map((e) => {
    const r = effectiveStatus(e, { now, maxEvidenceAgeDays: m.policy.maxEvidenceAgeDays });
    const fixtures = e.evidence.length ? [...new Set(e.evidence.map((x) => `\`${x.path}\` (${x.kind})`))].join('<br>') : '—';
    const sha = e.evidence.length ? [...new Set(e.evidence.map((x) => `${x.sha.slice(0, 7)} ${x.date} ${x.result}`))].join('<br>') : '—';
    return `| ${cell(e.provider)} | ${cell(e.interface)}${e.interfaceDate ? ` (profile dated ${e.interfaceDate})` : ''} | ${cell(e.capability)} | ${fixtures} | ${sha} | ${e.claimedStatus} | **${r.status}** | ${r.live} | ${cell(e.selectorDrift)} |`;
  });
  return [
    '| Provider | Interface | Capability | Fixture / test | Evidence SHA, date, result | Claimed | Effective | Live | Selector / interface drift |',
    '|---|---|---|---|---|---|---|---|---|',
    ...rows,
  ].join('\n');
}
