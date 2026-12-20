/**
 * Model and mode drift (Milestone 03, owner decision 2026-12-19).
 *
 * The model picker and the search or research mode a provider page shows are
 * recorded as evidence with each finished reply. When one differs from the
 * label configured for that session, or, without a configuration, from the
 * label first seen in that session, the owner gets a warning. Drift never
 * blocks the loop, and the extension never opens or changes a picker.
 *
 * Labels are untrusted page text: they are cleaned (icon ligatures such as
 * "keyboard_arrow_down" removed, whitespace collapsed) and bounded before
 * they are stored or shown. Pure functions; the engine saves the project.
 */
import type { ChatInspection } from '../../shared/types/messages';

/** Longest label kept (same bound as ChatInspection's model and mode labels). */
export const MAX_LABEL_CHARS = 80;
/** Distinct drifted labels remembered per session, so each is warned about once. */
const MAX_WARNED = 10;

export type LabelKind = 'model' | 'mode';

export interface PageLabels {
  model?: string;
  mode?: string;
}

/** What a session's page showed first (the reference when nothing is configured). */
export interface LabelBaseline extends PageLabels {
  /** When the first label was seen. */
  since: number;
  /** `kind:label` pairs already warned about (bounded). */
  warned?: string[];
}

export interface LabelDrift {
  kind: LabelKind;
  expected: string;
  shown: string;
  basis: 'configured' | 'first_seen';
}

// Material icon ligatures rendered as text inside buttons ("keyboard_arrow_down", "arrow_drop_down", "expand_more").
const LIGATURE_RE = /(?<![\p{L}\p{N}_])[a-z]+(?:_[a-z]+)+(?![\p{L}\p{N}_])/gu;

/** The label as shown, without icon ligatures, collapsed and bounded; undefined when nothing is left. */
export function cleanLabel(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const s = raw.replace(LIGATURE_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_CHARS);
  return s || undefined;
}

const key = (s: string) => s.toLocaleLowerCase();

/** The labels a page shows, cleaned. */
export function pageLabels(ins: Pick<ChatInspection, 'modelLabel' | 'modeLabel'>): PageLabels {
  const model = cleanLabel(ins.modelLabel);
  const mode = cleanLabel(ins.modeLabel);
  return { ...(model && { model }), ...(mode && { mode }) };
}

/**
 * Differences between what the page shows and the reference. A label the
 * page does not show is not drift (it may simply not be readable).
 */
export function labelDrift(shown: PageLabels, reference: PageLabels, basis: LabelDrift['basis']): LabelDrift[] {
  const out: LabelDrift[] = [];
  for (const kind of ['model', 'mode'] as const) {
    const s = cleanLabel(shown[kind]);
    const e = cleanLabel(reference[kind]);
    if (s && e && key(s) !== key(e)) out.push({ kind, expected: e, shown: s, basis });
  }
  return out;
}

/** Owner-facing warning for one drift. Untrusted labels are quoted and bounded. */
export function driftWarning(who: string, d: LabelDrift): string {
  const ref = d.basis === 'configured' ? 'configured for this session' : 'first seen in this session';
  return `${who}: the ${d.kind} shown is "${d.shown}", not "${d.expected}" (${ref}). Recorded as evidence; the loop keeps going, and the extension never changes the ${d.kind} picker. Check the conversation if this matters for the research.`;
}

export interface LabelObservation {
  /** Labels to record on the turn as evidence (absent when the page showed none). */
  labels?: PageLabels;
  /** Drift not warned about before in this session. */
  warnings: LabelDrift[];
  /** Whether the stored baselines changed (the caller saves). */
  changed: boolean;
}

/**
 * Records what a finished reply's page shows for one session (`sessionKey`:
 * the researcher ID for pool researchers, else the session). Without a
 * configured label the first label seen becomes the reference; a drift is
 * reported once per distinct shown label.
 */
export function observeLabels(
  baselines: Record<string, LabelBaseline>,
  sessionKey: string,
  ins: Pick<ChatInspection, 'modelLabel' | 'modeLabel'>,
  now: number,
  configured: PageLabels = {},
): LabelObservation {
  const labels = pageLabels(ins);
  if (!labels.model && !labels.mode) return { warnings: [], changed: false };
  let changed = false;
  let base = baselines[sessionKey];
  if (!base) {
    base = baselines[sessionKey] = { since: now };
    changed = true;
  }
  for (const kind of ['model', 'mode'] as const) {
    if (labels[kind] && !base[kind]) {
      base[kind] = labels[kind];
      changed = true;
    }
  }
  const drift = [
    ...labelDrift(labels, configured, 'configured'),
    // A kind with a configured label is compared with it only.
    ...labelDrift(labels, { ...(!cleanLabel(configured.model) && base.model && { model: base.model }), ...(!cleanLabel(configured.mode) && base.mode && { mode: base.mode }) }, 'first_seen'),
  ];
  const warned = new Set(base.warned ?? []);
  const warnings = drift.filter((d) => !warned.has(`${d.kind}:${key(d.shown)}`));
  if (warnings.length) {
    base.warned = [...warned, ...warnings.map((d) => `${d.kind}:${key(d.shown)}`)].slice(-MAX_WARNED);
    changed = true;
  }
  return { labels, warnings, changed };
}
