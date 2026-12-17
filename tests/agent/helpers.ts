import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, ResolvedElement } from '../../src/shared/types/results';
import type { ToolCall } from '../../src/agent/types';

export const call = (name: string, args: Record<string, unknown> = {}): ToolCall => ({ id: `c_${name}`, name, arguments: JSON.stringify(args) });

export function ok(action: BrowserAction, status: ActionResult['verification']['status'] = 'verified', result?: unknown): ActionResult {
  return { success: true, action, result, verification: { status, evidence: [status] }, timestamp: 0, durationMs: 1 };
}

export function fail(action: BrowserAction, code: string, retryable = false, details?: Record<string, unknown>): ActionResult {
  return {
    success: false,
    action,
    verification: { status: 'not_applicable', evidence: [] },
    error: { code: code as never, message: `${code} happened`, retryable, ...(details && { details }) },
    timestamp: 0,
    durationMs: 1,
  };
}

export function el(p: Partial<ResolvedElement> = {}): ResolvedElement {
  return { ref: 'e1', role: 'button', name: 'Go', tag: 'button', editable: false, visible: true, inViewport: true, box: { x: 0, y: 0, width: 1, height: 1 }, ...p } as ResolvedElement;
}
