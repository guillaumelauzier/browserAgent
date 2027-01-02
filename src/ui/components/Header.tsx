import { BROWSER_PAGES, SETTINGS_PAGES, useBackground, type PageId } from '../hooks/useBackground';
import { Badge } from './primitives';
import { useWorkflowsWaiting } from './workflows/useWorkflowsWaiting';

const NAV: { id: PageId; label: string }[] = [
  { id: 'agent', label: 'Agent' },
  { id: 'data', label: 'Data' },
  { id: 'crm', label: 'CRM' },
  { id: 'applications', label: 'Applications' },
  { id: 'business', label: 'Business' },
  { id: 'research', label: 'Research' },
  { id: 'loop', label: 'Loop' },
  { id: 'workflows', label: 'Workflows' },
  { id: 'qa', label: 'QA' },
  { id: 'control', label: 'Browser' },
  { id: 'history', label: 'History' },
  { id: 'settings', label: 'Settings' },
];

const isActive = (page: PageId, id: PageId) => page === id || (id === 'control' && BROWSER_PAGES.includes(page)) || (id === 'settings' && SETTINGS_PAGES.includes(page));

const MODE_LABEL = { assisted: 'Assisted', supervised: 'Supervised', autonomous: 'Autonomous' } as const;

export function Header() {
  const { page, setPage, running, settings, activeTab, approvals, tasks, jobs, researchProjects, loops } = useBackground();
  const workflowsWaiting = useWorkflowsWaiting();
  const loopWaiting = loops.some((p) => p.status === 'awaiting_user' || (p.status === 'paused' && !!p.blockedReason) || (p.status === 'running' && !!p.attentionHold));
  const researchWaiting = researchProjects.some((p) => p.status === 'awaiting_user');
  const jobWaiting = jobs.some((j) => j.status === 'awaiting_user' || j.status === 'awaiting_plan_approval');
  const agentBusy = tasks.some((t) => t.status === 'running' || t.status === 'interpreting' || t.status === 'planning');
  const agentWaiting = tasks.some((t) => !t.jobId && (t.status === 'awaiting_user' || t.status === 'awaiting_plan_approval'));
  const host = activeTab.origin ? new URL(activeTab.origin).host : activeTab.tab?.url?.split(':')[0] ?? 'No tab';
  return (
    <header className="app-header">
      <div className="brand-row">
        <div className="brand">
          <span className="logo" aria-hidden="true" />
          <span className="brand-name">Browser Agent</span>
        </div>
        <div className="status-row">
          {settings && <Badge tone="accent" title="Execution mode">{MODE_LABEL[settings.executionMode]}</Badge>}
          <span
            className={`status-dot ${running || agentBusy ? 'busy' : approvals.length || agentWaiting ? 'waiting' : 'idle'}`}
            title={running || agentBusy ? 'Running' : approvals.length || agentWaiting ? 'Waiting for you' : 'Idle'}
          />
        </div>
      </div>
      <div className="tab-chip" title={activeTab.tab?.url}>
        {activeTab.tab?.favIconUrl ? <img src={activeTab.tab.favIconUrl} alt="" width={14} height={14} /> : <span className="favicon-fallback" />}
        <span className="tab-chip-title">{activeTab.tab?.title || 'Untitled'}</span>
        <span className="tab-chip-host">{host}</span>
      </div>
      <nav className="nav" role="tablist">
        {NAV.map((n) => (
          <button
            key={n.id}
            type="button"
            role="tab"
            aria-selected={isActive(page, n.id)}
            className={`nav-item ${isActive(page, n.id) ? 'active' : ''}`}
            onClick={() => setPage(n.id === 'control' && BROWSER_PAGES.includes(page) ? page : n.id)}
          >
            {n.label}
            {n.id === 'agent' && agentWaiting && <span className="nav-dot" />}
            {n.id === 'data' && jobWaiting && <span className="nav-dot" />}
            {n.id === 'research' && researchWaiting && <span className="nav-dot" />}
            {n.id === 'loop' && loopWaiting && <span className="nav-dot" />}
            {n.id === 'workflows' && workflowsWaiting && <span className="nav-dot" data-testid="wf-nav-dot" />}
          </button>
        ))}
      </nav>
    </header>
  );
}
