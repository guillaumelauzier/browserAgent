/**
 * Reads a run goal written in English (#370) with fixed rules. No model: the
 * result only fills in the form, and anything it does not honour is said in
 * `notes`. The background still resolves and checks the scope.
 */
import type { CapabilityId } from './types';

export interface ParsedGoal {
  capability?: CapabilityId;
  urls: string[];
  audience?: string;
  notes: string[];
}

export const MAX_GOAL = 500;

/** In order: the first match decides. */
const KINDS: readonly [CapabilityId, RegExp][] = [
  ['retest', /\bre-?(?:test|check)\b/i],
  ['quick_smoke', /\bsmoke\b|\bquick(?:ly)?\s+(?:check|test|look)|\b(?:check|test)\b.*\bquickly\b/i],
  ['ux_audit', /\baudit\b|\bux\b|\busability\b/i],
  ['site_map', /\bsite ?map\b|\bcoverage\b|\bmap\b.*\b(?:site|pages|routes)\b|\b(?:discover|find|list)\b.*\b(?:pages|routes)\b/i],
  ['crm_review', /\bcrm\b|\bconnections\b|\bcontacts\b/i],
  ['job_shortlist', /\bjobs?\b|\bcover letters?\b|\bcv\b/i],
  ['business_research', /\bcompetitors?\b|\bpartners?\b|\bcompan(?:y|ies)\b|\bregist(?:er|ry)\b/i],
];

export function parseGoal(text: string): ParsedGoal {
  const urls = [...new Set((text.match(/https?:\/\/[^\s<>"')\]]+/gi) ?? []).map((u) => u.replace(/[.,;:!?]+$/, '')))];
  const words = text.replace(/https?:\/\/\S+/gi, ' ');
  const capability = KINDS.find(([, re]) => re.test(words))?.[0];
  const audience = /\bfor\s+(?:my\s+|our\s+|the\s+)?([a-z][\w' -]{2,60}?)(?=\s+(?:and|on|with|then|in|at)\b|\s*[.,;!?]|\s*$)/i.exec(words)?.[1]?.trim();
  const notes: string[] = [];
  if (!capability) notes.push('The goal does not say which kind of run you want. Choose one below.');
  if (/\b(?:mobile|phones?|tablets?|small screens?)\b/i.test(words)) notes.push('Phone and tablet sizes cannot be set yet. Pages are checked at the current size of the window.');
  if (/\b(?:except|excluding|exclude|ignore|skip)\b/i.test(words)) notes.push('Excluded pages come from the project. Check them in the plan.');
  if (/\bissues?\b|\btickets?\b/i.test(words)) notes.push(capability === 'ux_audit' ? 'The run does not draft or post issues. Draft them from its report on the QA page.' : 'Issues are not drafted or posted by this kind of run. Findings stay on this device.');
  else if (/\b(?:publish|post|send|submit|email)\b/i.test(words)) notes.push('A run does not send or publish anything.');
  return { ...(capability && { capability }), urls, ...(audience && { audience }), notes };
}
