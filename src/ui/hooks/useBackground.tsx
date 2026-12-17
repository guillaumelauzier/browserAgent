import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { BrowserAction, ElementTarget } from '../../shared/types/actions';
import type { ActionResult } from '../../shared/types/results';
import type { ApprovalRequest, TimelineEntry } from '../../shared/types/messages';
import type { Settings, SettingsPatch } from '../../shared/types/settings';
import { LIMITS } from '../../shared/constants';
import { request, subscribe } from '../api/client';
import { useActiveTab, type ActiveTabState } from './useActiveTab';

export type PageId = 'agent' | 'control' | 'inspector' | 'timeline' | 'audit' | 'settings';

interface BackgroundState {
  settings: Settings | null;
  timeline: TimelineEntry[];
  approvals: ApprovalRequest[];
  activeTab: ActiveTabState;
  running: number;
  page: PageId;
  setPage: (p: PageId) => void;
  draftTarget: ElementTarget | null;
  setDraftTarget: (t: ElementTarget | null) => void;
  /** Runs an action against the active tab (unless the action names a tab). */
  run: (action: BrowserAction) => Promise<ActionResult>;
  updateSettings: (patch: SettingsPatch) => Promise<void>;
  resolveApproval: (id: string, approved: boolean) => Promise<void>;
  clearTimeline: () => void;
}

const Ctx = createContext<BackgroundState | null>(null);

export function BackgroundProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [timeline, setTimeline] = useState<TimelineEntry[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [running, setRunning] = useState(0);
  const [page, setPage] = useState<PageId>('control');
  const [draftTarget, setDraftTarget] = useState<ElementTarget | null>(null);
  const activeTab = useActiveTab();

  const loadInitial = useCallback(() => {
    request({ type: 'getSettings' }).then(setSettings).catch(() => undefined);
    request({ type: 'getPendingApprovals' }).then(setApprovals).catch(() => undefined);
    request({ type: 'getTimeline' }).then(setTimeline).catch(() => undefined);
  }, []);

  useEffect(() => {
    loadInitial();
    return subscribe((e) => {
      switch (e.type) {
        case 'timeline':
          setTimeline((t) => [...t, e.entry].slice(-LIMITS.timelineMaxEntries));
          break;
        case 'approvalRequested':
          setApprovals((a) => [...a.filter((x) => x.id !== e.approval.id), e.approval]);
          break;
        case 'approvalResolved':
          setApprovals((a) => a.filter((x) => x.id !== e.id));
          break;
        case 'settingsChanged':
          setSettings(e.settings);
          break;
      }
    }, loadInitial);
  }, [loadInitial]);

  const tabId = activeTab.tab?.id;
  const run = useCallback(
    async (action: BrowserAction) => {
      setRunning((n) => n + 1);
      try {
        const withTab = action.tabId === undefined && tabId !== undefined && action.type !== 'openTab' && action.type !== 'listTabs' ? { ...action, tabId } : action;
        return await request({ type: 'executeAction', action: withTab, initiator: 'user' });
      } finally {
        setRunning((n) => n - 1);
        activeTab.refresh();
      }
    },
    [tabId, activeTab],
  );

  const updateSettings = useCallback(async (patch: SettingsPatch) => {
    setSettings(await request({ type: 'updateSettings', patch }));
  }, []);

  const resolveApproval = useCallback(async (id: string, approved: boolean) => {
    await request({ type: 'resolveApproval', id, approved });
    setApprovals((a) => a.filter((x) => x.id !== id));
  }, []);

  const value = useMemo<BackgroundState>(
    () => ({ settings, timeline, approvals, activeTab, running, page, setPage, draftTarget, setDraftTarget, run, updateSettings, resolveApproval, clearTimeline: () => setTimeline([]) }),
    [settings, timeline, approvals, activeTab, running, page, draftTarget, run, updateSettings, resolveApproval],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useBackground(): BackgroundState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useBackground must be used inside BackgroundProvider');
  return v;
}
