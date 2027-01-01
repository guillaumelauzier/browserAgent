import { MAX_INSPECT_HEADINGS, safeLinkHref } from '../browser/dom/pageInspection';
import type { DomQueryEvidence } from './domQuery';

/** The versioned shape of the JSON returned by a deterministic query. */
export type DomQueryArtifact = Omit<DomQueryEvidence, 'readMs' | 'evalMs'> & { schemaVersion: 1 };

type RecordValue = Record<string, unknown>;
const record = (v: unknown): v is RecordValue => v !== null && typeof v === 'object' && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const position = (v: unknown): boolean => count(v) && v > 0;
const string = (v: unknown): boolean => typeof v === 'string';
const boolean = (v: unknown): boolean => typeof v === 'boolean';
const optional = (predicate: (v: unknown) => boolean) => (v: unknown): boolean => v === undefined || predicate(v);

type Fields = Record<string, (v: unknown) => boolean>;
const shape = (v: unknown, fields: Fields): v is RecordValue =>
  record(v) && Object.keys(v).every((key) => Object.hasOwn(fields, key)) &&
  Object.entries(fields).every(([key, check]) => check(v[key]));

const matchFields = {
  ordinal: position, role: string, name: string, visible: (v: unknown) => v === true, enabled: boolean,
  checked: optional(boolean), value: optional(string), selected: optional(string),
  sensitive: optional(boolean), valueLength: optional(count),
};
const optionFields = {
  ordinal: position, text: string, selected: boolean, disabled: boolean,
  value: optional(string), group: optional(string),
};
const artifactFields: Fields = {
  schemaVersion: (v) => v === 1,
  kind: (v) => ['count', 'count_assert', 'exists', 'state', 'value', 'selected', 'text', 'options', 'address', 'outline'].some((k) => k === v),
  description: string,
  outcome: (v) => ['answered', 'passed', 'failed', 'inconclusive'].some((outcome) => outcome === v),
  total: count,
  hidden: count,
  complete: boolean,
  modelCalls: (v) => v === 0,
  matches: (v) => Array.isArray(v) && v.length <= 50 && v.every((m) => shape(m, matchFields) &&
    (m.sensitive === true ? m.value === '[redacted]' && m.selected === undefined : m.valueLength === undefined)),
  options: optional((v) => Array.isArray(v) && v.length <= 200 && v.every((option) => shape(option, optionFields))),
  optionsTruncated: optional(boolean),
  outline: optional((v) => shape(v, {
    title: string,
    url: (value) => typeof value === 'string' && safeLinkHref(value, value) === value,
    headings: (headings) => Array.isArray(headings) && headings.length <= MAX_INSPECT_HEADINGS &&
      headings.every((heading) => shape(heading, { level: (n) => count(n) && n >= 1 && n <= 6, text: string })),
  })),
  selectionKept: optional((v) => shape(v, { selected: string })),
};

/** Validate the serialized artifact, including files read back from task storage. */
export function parseDomQueryJson(json: string): DomQueryArtifact | undefined {
  try {
    const value: unknown = JSON.parse(json);
    if (shape(value, artifactFields) && (value.outline === undefined || value.kind === 'outline')) return value as DomQueryArtifact;
  } catch {
    // A malformed result is not offered as a downloadable artifact.
  }
  return undefined;
}

export function formatDomQueryJson(evidence: DomQueryEvidence): string {
  const { readMs: _read, evalMs: _eval, matches, ...data } = evidence;
  const artifact: DomQueryArtifact = { schemaVersion: 1, ...data, matches: matches.filter((m) => m.visible) };
  const json = JSON.stringify(artifact, null, 2);
  if (!parseDomQueryJson(json)) throw new Error('The DOM query result did not match the JSON artifact schema.');
  return json;
}
