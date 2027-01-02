import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { BrowserAction, ElementTarget } from '../../shared/types/actions';
import type { ActionResult } from '../../shared/types/results';
import type { ApprovalRequest, TimelineEntry } from '../../shared/types/messages';
import type { Settings, SettingsPatch } from '../../shared/types/settings';
import type { TaskRecord, TaskStatus } from '../../agent/types';
import type { JobRecord } from '../../jobs/types';
import type { ResearchProject } from '../../research/types';
import type { LoopProject } from '../../research/loop/types';
import { LIMITS } from '../../shared/constants';
import { request, subscribe } from '../api/client';
import { useActiveTab, type ActiveTabState } from './useActiveTab';

export type PageId = 'agent' | 'data' | 'crm' | 'applications' | 'business' | 'research' | 'loop' | 'workflows' | 'qa' | 'control' | 'inspector' | 'timeline' | 'history' | 'settings' | 'diagnostics' | 'googleSetup';

/** Pages grouped under the "Browser" tab. */
export const BROWSER_PAGES: PageId[] = ['control', 'inspector', 'timeline'];
/** Pages opened from Settings (the Settings tab stays highlighted). */
export const SETTINGS_PAGES: PageId[] = ['diagnostics', 'googleSetup'];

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
  /** Recent tasks, newest first (kept live by background events). */
  tasks: TaskRecord[];
  selectedTaskId: string | null;
  selectTask: (id: string | null) => void;
  refreshTasks: () => void;
  /** Table jobs, newest first. */
  jobs: JobRecord[];
  refreshJobs: () => void;
  /** Research projects, newest first. */
  researchProjects: ResearchProject[];
  refreshResearch: () => void;
  /** Increases on every research event, so open project views can reload. */
  researchRev: number;
  /** Permission patterns of the active tab's embedded frames that the agent could not read for lack of access. */
  frameAccess: string[];
  /** Drops a pattern once the user granted it (the next snapshot reads the frame). */
  frameAccessGranted: (pattern: string) => void;
  /** Research loops (Milestone 7), newest first, and a revision counter for open views. */
  loops: LoopProject[];
  refreshLoops: () => void;
  loopRev: number;
}

const Ctx = createContext<BackgroundState | null>(null);

const LIVE: TaskStatus[] = ['interpreting', 'planning', 'awaiting_plan_approval', 'running', 'awaiting_user'];

export function BackgroundProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [timeline, setTimeline] = useState<TimelineEntry[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [running, setRunning] = useState(0);
  const [page, setPage] = useState<PageId>(() => (typeof location !== 'undefined' && location.hash === '#loop' ? 'loop' : 'agent'));
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [selectedTaskId, selectTask] = useState<string | null>(null);
  const refreshTasks = useCallback(() => {
    request({ type: 'listTasks', limit: 50 })
      .then((list) => {
        setTasks(list);
        // On open, show a task that is in progress or waiting for the user.
        const live = list.find((t) => LIVE.includes(t.status) && !t.jobId);
        if (live) selectTask((cur) => cur ?? live.id);
      })
      .catch(() => undefined);
  }, []);
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const refreshJobs = useCallback(() => {
    request({ type: 'jobsList', limit: 30 }).then(setJobs).catch(() => undefined);
  }, []);
  const [researchProjects, setResearchProjects] = useState<ResearchProject[]>([]);
  const [researchRev, setResearchRev] = useState(0);
  const refreshResearch = useCallback(() => {
    request({ type: 'researchProjectsList', limit: 50 }).then(setResearchProjects).catch(() => undefined);
  }, []);
  const [loops, setLoops] = useState<LoopProject[]>([]);
  const [loopRev, setLoopRev] = useState(0);
  const refreshLoops = useCallback(() => {
    request({ type: 'loopList' }).then(setLoops).catch(() => undefined);
  }, []);
  const [draftTarget, setDraftTarget] = useState<ElementTarget | null>(null);
  const activeTab = useActiveTab();
  const [frameAccessByTab, setFrameAccessByTab] = useState<Record<number, string[]>>({});

  const loadInitial = useCallback(() => {
    request({ type: 'getSettings' }).then(setSettings).catch(() => undefined);
    request({ type: 'getPendingApprovals' }).then(setApprovals).catch(() => undefined);
    request({ type: 'getTimeline' }).then(setTimeline).catch(() => undefined);
    refreshTasks();
    refreshJobs();
    refreshResearch();
    refreshLoops();
  }, [refreshTasks, refreshJobs, refreshResearch, refreshLoops]);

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
        case 'research':
          setResearchProjects((list) => [e.project, ...list.filter((p) => p.id !== e.project.id)].sort((a, b) => b.createdAt - a.createdAt));
          setResearchRev((n) => n + 1);
          break;
        case 'frameAccess':
          setFrameAccessByTab((m) => ({ ...m, [e.tabId]: e.patterns }));
          break;
        case 'loop':
          setLoops((list) => [e.project, ...list.filter((p) => p.id !== e.project.id)].sort((a, b) => b.createdAt - a.createdAt));
          setLoopRev((n) => n + 1);
          break;
        case 'job':
          setJobs((list) => [e.job, ...list.filter((j) => j.id !== e.job.id)].sort((a, b) => b.createdAt - a.createdAt));
          break;
        case 'task':
          setTasks((list) => {
            // A task we have not seen yet was just started (here or elsewhere): show it.
            if (!list.some((t) => t.id === e.task.id) && LIVE.includes(e.task.status) && !e.task.jobId) selectTask(e.task.id);
            return [e.task, ...list.filter((t) => t.id !== e.task.id)].sort((a, b) => b.createdAt - a.createdAt);
          });
          break;
      }
    }, loadInitial);
  }, [loadInitial]);

  const tabId = activeTab.tab?.id;
  useEffect(() => {
    if (tabId === undefined) return;
    request({ type: 'getFrameAccess', tabId })
      .then((patterns) => setFrameAccessByTab((m) => ({ ...m, [tabId]: patterns })))
      .catch(() => undefined);
  }, [tabId]);
  const frameAccess = useMemo(() => (tabId === undefined ? [] : (frameAccessByTab[tabId] ?? [])), [tabId, frameAccessByTab]);
  const frameAccessGranted = useCallback(
    (pattern: string) => {
      if (tabId !== undefined) setFrameAccessByTab((m) => ({ ...m, [tabId]: (m[tabId] ?? []).filter((p) => p !== pattern) }));
    },
    [tabId],
  );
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
    () => ({
      settings, timeline, approvals, activeTab, running, page, setPage, draftTarget, setDraftTarget, run, updateSettings, resolveApproval,
      clearTimeline: () => setTimeline([]),
      tasks, selectedTaskId, selectTask, refreshTasks, jobs, refreshJobs, researchProjects, refreshResearch, researchRev, loops, refreshLoops, loopRev, frameAccess, frameAccessGranted,
    }),
    [settings, timeline, approvals, activeTab, running, page, draftTarget, run, updateSettings, resolveApproval, tasks, selectedTaskId, refreshTasks, jobs, refreshJobs, researchProjects, refreshResearch, researchRev, loops, refreshLoops, loopRev, frameAccess, frameAccessGranted],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useBackground(): BackgroundState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useBackground must be used inside BackgroundProvider');
  return v;
}
