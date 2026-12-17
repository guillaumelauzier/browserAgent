import type { BrowserController } from '../browser/BrowserController';
import type { TabsPort } from '../browser/tabs/TabManager';
import type { ApprovalManager } from '../security/approval/ApprovalManager';
import type { AuditLog } from '../security/audit/AuditLog';
import type { SettingsStore } from '../storage/settings/SettingsStore';
import type { EventHub } from './EventHub';
import { AgentError, toActionError } from '../shared/types/results';
import type { Envelope, UiRequest } from '../shared/types/messages';

export interface RouterDeps {
  controller: BrowserController;
  tabs: TabsPort;
  approvals: ApprovalManager;
  audit: AuditLog;
  settings: SettingsStore;
  hub: EventHub;
}

/** Handles side-panel requests. Pure dispatch: all behaviour lives in the injected services. */
export async function routeRequest(req: UiRequest, d: RouterDeps): Promise<Envelope<unknown>> {
  try {
    const data = await dispatch(req, d);
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: toActionError(err) };
  }
}

async function dispatch(req: UiRequest, d: RouterDeps): Promise<unknown> {
  switch (req.type) {
    case 'executeAction':
      return d.controller.executeAction(req.action, { initiator: req.initiator });
    case 'getActiveTab':
      return d.tabs.getActive();
    case 'getSettings':
      return d.settings.get();
    case 'updateSettings': {
      const s = await d.settings.update(req.patch);
      d.hub.emit({ type: 'settingsChanged', settings: s });
      return s;
    }
    case 'resolveApproval':
      return d.approvals.resolve(req.id, req.approved);
    case 'getPendingApprovals':
      return d.approvals.list();
    case 'getAuditLog':
      return d.audit.recent(req.limit ?? 100);
    case 'clearAuditLog':
      await d.audit.clear();
      return true;
    case 'getTimeline':
      return d.hub.timeline();
    default:
      throw new AgentError('INVALID_ACTION', `Unknown request ${(req as { type?: string }).type}`);
  }
}
