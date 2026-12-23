/**
 * Stable identity of a finding (#354): a hash over the project key, component,
 * rule and normalised failure condition. The title, build, route, viewport and
 * time are left out, so the same defect on another device or build is the same
 * finding. Changing anything here changes every saved fingerprint: raise the
 * version and keep the old one readable.
 */
import { sha256Hex } from '../../research/orchestration/promptLibrary';
import type { ObservationData } from './redact';

const VERSION = 'qaf1';

const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
const VOLATILE: [RegExp, string][] = [
  [/\[(?:phone|id)\]/g, '<n>'],
  [/\b\d{4}-\d{2}-\d{2}(?:t[\d:.]+z?)?\b/g, '<date>'],
  [new RegExp(`\\b(?:\\d{1,2} ${MONTH}|${MONTH} \\d{1,2})(?:,? \\d{4})?\\b`, 'g'), '<date>'],
  [/\b\d+ ?[x×] ?\d+\b/g, '<n>'],
  [/\b\d{1,2}:\d{2}(?::\d{2})?(?: ?[ap]m)?\b/g, '<time>'],
  [/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/g, '<n>'],
  [/\b\d+(?:[.,]\d+)? ?(?:ms|s|sec|seconds?|minutes?|px|kb|mb|%)(?![a-z])/g, '<n>'],
];
/** Numbers that say what failed, not how often: HTTP errors, "step 2", "WCAG 1.4.3". */
const MEANINGFUL_BEFORE = /(?:step|level|criterion|wcag|error|code|status|http) $/;
const HTTP_ERROR = /^(?:40\d|41\d|42[1-9]|431|451|50\d|51[01])$/;

/** The failure condition without counts, dates, times and identifiers. */
export function normalizeCondition(condition: string): string {
  let out = condition.toLowerCase();
  for (const [re, to] of VOLATILE) out = out.replace(re, to);
  return out
    .replace(/(?<![\w.])\d+(?:[.,]\d+)*(?![\w])/g, (n, at: number, all: string) => (HTTP_ERROR.test(n) || MEANINGFUL_BEFORE.test(all.slice(0, at)) || /^\d+(?:\.\d+){2,}$/.test(n) ? n : '<n>'))
    .replace(/\s+/g, ' ')
    .replace(/[\s.!]+$/, '')
    .trim();
}

export type Identity = Pick<ObservationData, 'projectKey' | 'component' | 'rule' | 'failureCondition'>;

/** The text that is hashed. JSON keeps the four parts apart. */
export function identityText(o: Identity): string {
  return JSON.stringify([VERSION, o.projectKey, o.component.toLowerCase(), o.rule.toLowerCase(), normalizeCondition(o.failureCondition)]);
}

export async function fingerprintOf(o: Identity): Promise<string> {
  return `${VERSION}_${(await sha256Hex(identityText(o))).slice(0, 32)}`;
}
