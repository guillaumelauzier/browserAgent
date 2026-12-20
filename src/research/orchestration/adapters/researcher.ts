/**
 * Shared researcher-session logic for the Perplexity (#33) and Gemini (#34)
 * adapters: structured Drive receipt extraction and evidence-based Drive
 * capability detection. A receipt is the researcher's own, untrusted claim;
 * it only points the independent Drive check (#37) at a document.
 */
import type { ChatPlatformId } from '../../../shared/types/messages';
import type { CapabilityRecord } from '../../loop/types';
import { parseDeliveryReport, type DeliveryReportV2 } from '../assignmentProtocol';
import { platformName } from './common';
import type { AdapterState } from './types';

/** Researcher replies above this length are not searched for a receipt. */
export const MAX_RECEIPT_REPLY_CHARS = 500_000;

export interface ReceiptExpectation {
  assignmentId: string;
  /** The stable researcher ID the assignment was dispatched to. */
  agentId: string;
  waveId?: string;
}

export type ReceiptResult =
  | { kind: 'receipt'; report: DeliveryReportV2 }
  | { kind: 'none'; reason: string }
  | { kind: 'rejected'; reason: string };

/**
 * The delivery receipt for exactly this assignment. A receipt naming another
 * researcher or wave is rejected (copied or misrouted), not reinterpreted.
 */
export function extractReceipt(reply: string, expect: ReceiptExpectation): ReceiptResult {
  if (!reply?.trim()) return { kind: 'none', reason: 'The reply is empty.' };
  if (reply.length > MAX_RECEIPT_REPLY_CHARS) return { kind: 'rejected', reason: 'The reply is too long to search for a receipt.' };
  const report = parseDeliveryReport(reply, expect.assignmentId);
  if (!report) return { kind: 'none', reason: `The reply has no delivery receipt for assignment ${expect.assignmentId}.` };
  if (report.agentId && report.agentId !== expect.agentId) return { kind: 'rejected', reason: `The receipt for ${expect.assignmentId} names another researcher.` };
  if (expect.waveId && report.waveId && report.waveId.toLowerCase() !== expect.waveId.toLowerCase()) return { kind: 'rejected', reason: `The receipt for ${expect.assignmentId} names another wave.` };
  return { kind: 'receipt', report };
}

/** "Cannot access Drive" in a researcher reply (also read by ../deliveryBlockers.ts). */
export const NO_DRIVE_RE =
  /\b(?:(?:can(?:no|'|’)t|cannot|unable to|not able to|don(?:'|’)t have (?:the ability|access) to)\s+(?:access|save (?:files )?to|write to|upload to|create (?:files|documents) in|publish (?:to|in))\s+(?:your\s+)?(?:Google\s+)?Drive|(?:Google\s+)?(?:Drive|Workspace)\s+(?:extension|app|connector|integration)\s+is\s+(?:not (?:enabled|connected|available)|disabled|turned off))/i;

export type DriveSignal =
  /** The independent Drive check (#37) found the document. */
  | { kind: 'verified'; fileName: string }
  /** A finished researcher reply, read for an explicit "cannot access Drive". */
  | { kind: 'reply'; text: string }
  /** The receipt pointed at a document the Drive check did not find. */
  | { kind: 'not_found'; message: string };

/**
 * Drive publishing capability from evidence, never assumed: a connected Drive
 * or a researcher's claim proves nothing; only a verified document makes it
 * available. Returns the record to store, or undefined when the signal says
 * nothing new (the previous record stands; a fresh session stays unknown).
 */
export function detectDriveCapability(provider: ChatPlatformId, prev: CapabilityRecord | undefined, signal: DriveSignal, at: number): CapabilityRecord | undefined {
  const name = platformName(provider);
  switch (signal.kind) {
    case 'verified':
      return { state: 'available', evidence: `Document "${signal.fileName.slice(0, 120)}" verified in Drive.`, at };
    case 'reply': {
      const m = signal.text.match(NO_DRIVE_RE);
      return m ? { state: 'blocked', evidence: `${name} said it cannot publish to Drive: "${m[0].slice(0, 160)}"`, at } : undefined;
    }
    case 'not_found':
      return { state: prev?.state === 'blocked' ? 'blocked' : 'partial', evidence: `Reported a document that was not found: ${signal.message.slice(0, 200)}`, at };
  }
}

/** Owner instructions shared by researcher sessions. Nothing here bypasses a limit or switches accounts. */
export function researcherInstructions(provider: ChatPlatformId, state: AdapterState): string {
  const name = platformName(provider);
  switch (state) {
    case 'login_required':
      return `Sign in to ${name} yourself in this browser profile, open the researcher's conversation, then resume.`;
    case 'captcha':
      return `${name} is asking for a human-verification check. Complete it yourself, then resume. The extension never solves it.`;
    case 'quota_limited':
      return `${name} reached a usage limit. This researcher is paused until the limit resets; the extension does not switch accounts or sessions to get around it. Resume after the reset, or reassign the work to another researcher.`;
    case 'wrong_conversation':
      return `Open the researcher's configured ${name} conversation (Open conversation), or update its address in the project registry, then resume.`;
    case 'error':
      return `${name} shows an error. Read it in the conversation; retry there yourself if appropriate, then resume.`;
    case 'unknown':
      return `The ${name} page could not be read (the site may have changed or a dialog covers it). Send the prompt by hand: copy it, paste it in the conversation, send it, then mark it as sent.`;
    case 'confirmation_requested':
      return `The provider asks for confirmation; review it in the ${name} conversation and answer it yourself, or decline it, then resume. The extension does not answer provider confirmations unless an explicit owner policy for this project allows that exact operation.`;
    case 'interrupted':
      return `${name}'s latest reply was stopped before it finished. Regenerate or continue it yourself in the conversation, or retry the assignment, then resume. A stopped reply is never read as finished.`;
    case 'research_in_progress':
    case 'generating':
    case 'awaiting_reply':
      return `${name} is still working. Nothing to do; the extension keeps waiting.`;
    case 'complete':
    case 'ready':
      return 'Nothing to do.';
    default:
      return `Check the ${name} conversation, then resume.`;
  }
}
