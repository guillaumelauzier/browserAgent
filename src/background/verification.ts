/**
 * Human-verification alerts and checks (#157), for agent tasks.
 *
 * When a task starts waiting for a challenge, the owner is told: the tab and
 * its window come to the front (setting), the toolbar shows "!", and a system
 * notification is shown when the owner turned it on. The notification names the site's host only,
 * never a path, page text or task content.
 *
 * Waiting tasks are checked read-only when their tab finishes loading and on
 * a one-minute alarm, which survives the worker and browser restarts. Nothing
 * here clicks, types into or scripts a challenge.
 */
import type { TaskRecord } from '../agent/types';
import type { Settings } from '../shared/types/settings';

export const VERIFICATION_ALARM = 'bia-verification';
const NOTIFICATION_PREFIX = 'bia-verify-';

export interface VerificationChromePorts {
  tabs: { get(tabId: number): Promise<{ windowId?: number; url?: string; pendingUrl?: string }>; update(tabId: number, props: { active: true }): Promise<unknown> };
  windows?: { update(windowId: number, props: { focused: true }): Promise<unknown> };
  /** The notifications API (absent where Chrome does not provide it). */
  notifications?: () => Promise<
    | {
        create(id: string, opts: { type: 'basic'; iconUrl: string; title: string; message: string; silent?: boolean; priority?: number }): Promise<unknown>;
        clear(id: string): Promise<unknown>;
      }
    | undefined
  >;
  alarms?: { create(name: string, info: { periodInMinutes: number }): unknown; clear(name: string): Promise<unknown> };
  iconUrl?: string;
}

export interface VerificationServiceDeps extends VerificationChromePorts {
  getSettings: () => Promise<Settings>;
  orchestrator: { verificationTaskIds(): Promise<string[]>; checkVerification(id: string): Promise<TaskRecord>; get(id: string): Promise<TaskRecord> };
  /** Recomputes the toolbar badge. */
  refreshBadge?: () => void;
}

function hostOf(origin: string): string {
  try {
    return new URL(origin).hostname || origin;
  } catch {
    return origin;
  }
}

export class VerificationService {
  private waiting = 0;

  constructor(private readonly d: VerificationServiceDeps) {}

  /** Number of agent tasks waiting for human verification (as of the last change or check). */
  pendingCount(): number {
    return this.waiting;
  }

  /** The orchestrator's `onVerification` hook. */
  async onVerification(task: TaskRecord, event: 'required' | 'cleared'): Promise<void> {
    if (event === 'required') await this.required(task);
    else await this.d.notifications?.().then((n) => n?.clear(`${NOTIFICATION_PREFIX}${task.id}`)).catch(() => undefined);
    await this.syncAlarm();
  }

  private async required(task: TaskRecord): Promise<void> {
    const p = task.pending;
    if (p?.kind !== 'verification') return;
    const settings = await this.d.getSettings().catch(() => undefined);
    const prefs = settings?.humanVerification;
    if (prefs?.focusTab !== false && p.tabId !== undefined) await this.focus(p.tabId).catch(() => undefined);
    if (prefs?.systemNotification) {
      const n = await this.d.notifications?.().catch(() => undefined);
      await n
        ?.create(`${NOTIFICATION_PREFIX}${task.id}`, {
          type: 'basic',
          iconUrl: this.d.iconUrl ?? 'icons/icon-128.png',
          title: 'Human verification required',
          message: `${hostOf(p.origin)} is asking for a verification check. BrowserAgent paused the task and will not interact with it: complete the check in the tab.`,
          silent: !prefs.sound,
          priority: 2,
        })
        .catch(() => undefined);
    }
  }

  /** Brings a tab and its window to the front. */
  async focus(tabId: number, expectedUrl?: string): Promise<void> {
    const tab = await this.d.tabs.get(tabId);
    if (expectedUrl !== undefined && (tab.url !== expectedUrl || (tab.pendingUrl !== undefined && tab.pendingUrl !== expectedUrl))) return;
    await this.d.tabs.update(tabId, { active: true });
    if (tab.windowId !== undefined) await this.d.windows?.update(tab.windowId, { focused: true }).catch(() => undefined);
  }

  /** An owner-attention hold already identified this research tab. Recheck its address before focusing it. */
  async focusResearchTab(tabId: number, observedUrl: string): Promise<void> {
    const prefs = await this.d.getSettings();
    if (prefs.humanVerification.focusTab) await this.focus(tabId, observedUrl);
  }

  /** Shows the tab of a task waiting for verification (the panel's "Show tab"; a notification click). */
  async focusTask(taskId: string): Promise<void> {
    const task = await this.d.orchestrator.get(taskId);
    if (task.pending?.kind === 'verification' && task.pending.tabId !== undefined) await this.focus(task.pending.tabId);
  }

  /** Checks every waiting task (alarm, start-up), or only those on `tabId` (a tab finished loading). */
  async checkAll(tabId?: number): Promise<void> {
    const ids = await this.d.orchestrator.verificationTaskIds().catch(() => []);
    for (const id of ids) {
      if (tabId !== undefined) {
        const t = await this.d.orchestrator.get(id).catch(() => undefined);
        if (t?.pending?.kind !== 'verification' || t.pending.tabId !== tabId) continue;
      }
      await this.d.orchestrator.checkVerification(id).catch(() => undefined);
    }
    await this.syncAlarm();
  }

  /** The alarm runs only while a task waits. */
  async syncAlarm(): Promise<void> {
    const ids = await this.d.orchestrator.verificationTaskIds().catch(() => []);
    const before = this.waiting;
    this.waiting = ids.length;
    if (ids.length) this.d.alarms?.create(VERIFICATION_ALARM, { periodInMinutes: 1 });
    else await this.d.alarms?.clear(VERIFICATION_ALARM).catch(() => undefined);
    if (before !== this.waiting) this.d.refreshBadge?.();
  }

  /** A notification click shows its task's tab. */
  static taskIdOfNotification(id: string): string | undefined {
    return id.startsWith(NOTIFICATION_PREFIX) ? id.slice(NOTIFICATION_PREFIX.length) : undefined;
  }
}
