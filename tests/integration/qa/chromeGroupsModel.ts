/**
 * Independent QA (#196): a stricter model of chrome.tabs.group and
 * chrome.tabGroups than the recording fakes in the feature suites.
 *
 * Modelled Chrome behaviour:
 * - a tab belongs to at most one group; grouping moves it;
 * - a group whose last tab leaves (or closes) is deleted;
 * - joining an unknown group id fails with "No group with id";
 * - Chrome can refuse any tab edit for a moment ("Tabs cannot be edited right
 *   now"); `refuseNext` injects that many refusals, `refuseJoinsOnly` limits
 *   them to calls that name an existing group (the #196 trigger).
 *
 * Synthetic only: no browser, no network.
 */
import type { TabGroupsPort } from '../../../src/research/loop/sessionTabs';

export class ChromeGroupsModel {
  private nextId = 700;
  readonly groups = new Map<number, { title: string; tabs: Set<number> }>();
  readonly tabGroup = new Map<number, number>();
  refuseNext = 0;
  refuseJoinsOnly = true;
  /** Refusals injected into chrome.tabGroups.update (title/colour), which Chrome can refuse the same way. */
  refuseUpdates = 0;
  /** Every chrome.tabs.group call, in order (`create` when no group id was passed). */
  readonly calls: { tabIds: number[]; groupId?: number; outcome: 'created' | 'joined' | 'refused' | 'gone' }[] = [];
  /** Optional delay, so concurrent callers interleave on real awaits. */
  latency: () => Promise<void> = async () => undefined;

  private detach(tabId: number): void {
    const gid = this.tabGroup.get(tabId);
    if (gid === undefined) return;
    this.tabGroup.delete(tabId);
    const g = this.groups.get(gid);
    if (!g) return;
    g.tabs.delete(tabId);
    if (!g.tabs.size) this.groups.delete(gid);
  }

  /** The owner (or a crash) closes a tab. */
  closeTab(tabId: number): void {
    this.detach(tabId);
  }

  /** The browser restarts: Chrome restores groups with new group ids and the tabs with new tab ids. */
  restart(tabIdMap: Map<number, number>): void {
    const old = [...this.groups.values()];
    this.groups.clear();
    this.tabGroup.clear();
    for (const g of old) {
      const id = this.nextId++;
      const tabs = new Set([...g.tabs].map((t) => tabIdMap.get(t)).filter((t): t is number => t !== undefined));
      if (!tabs.size) continue;
      this.groups.set(id, { title: g.title, tabs });
      for (const t of tabs) this.tabGroup.set(t, id);
    }
  }

  titled(title: string): number[] {
    return [...this.groups].filter(([, g]) => g.title === title).map(([id]) => id);
  }

  port(): TabGroupsPort {
    return {
      group: async (tabIds, groupId) => {
        await this.latency();
        if (this.refuseNext > 0 && (!this.refuseJoinsOnly || groupId !== undefined)) {
          this.refuseNext--;
          this.calls.push({ tabIds, ...(groupId !== undefined && { groupId }), outcome: 'refused' });
          throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
        }
        if (groupId !== undefined && !this.groups.has(groupId)) {
          this.calls.push({ tabIds, groupId, outcome: 'gone' });
          throw new Error(`No group with id: ${groupId}.`);
        }
        for (const t of tabIds) this.detach(t);
        const id = groupId ?? this.nextId++;
        const g = this.groups.get(id) ?? { title: '', tabs: new Set<number>() };
        for (const t of tabIds) {
          g.tabs.add(t);
          this.tabGroup.set(t, id);
        }
        this.groups.set(id, g);
        this.calls.push({ tabIds, ...(groupId !== undefined && { groupId }), outcome: groupId === undefined ? 'created' : 'joined' });
        return id;
      },
      title: async (groupId, title) => {
        const g = this.groups.get(groupId);
        if (g && this.refuseUpdates > 0) {
          this.refuseUpdates--;
          throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
        }
        if (g) g.title = title;
      },
      update: async (groupId, props) => {
        const g = this.groups.get(groupId);
        if (!g) throw new Error(`No group with id: ${groupId}.`);
        if (this.refuseUpdates > 0) {
          this.refuseUpdates--;
          throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
        }
        if (props.title !== undefined) g.title = props.title;
      },
      exists: async (groupId) => this.groups.has(groupId),
      get: async (groupId) => {
        const g = this.groups.get(groupId);
        return g ? { id: groupId, title: g.title, tabIds: [...g.tabs] } : undefined;
      },
      query: async ({ title }) => [...this.groups].filter(([, g]) => g.title === title).map(([id, g]) => ({ id, title: g.title, tabIds: [...g.tabs] })),
      groupOf: async (tabId) => this.tabGroup.get(tabId),
      ungroup: async (tabIds) => {
        for (const t of tabIds) this.detach(t);
      },
    };
  }
}
