import { useBackground, type PageId } from '../hooks/useBackground';
import { Badge } from './primitives';

const NAV: { id: PageId; label: string }[] = [
  { id: 'agent', label: 'Agent' },
  { id: 'control', label: 'Control' },
  { id: 'inspector', label: 'Inspector' },
  { id: 'timeline', label: 'Timeline' },
  { id: 'audit', label: 'Audit' },
  { id: 'settings', label: 'Settings' },
];

const MODE_LABEL = { assisted: 'Assisted', supervised: 'Supervised', autonomous: 'Autonomous' } as const;

export function Header() {
  const { page, setPage, running, settings, activeTab, approvals } = useBackground();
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
          <span className={`status-dot ${running ? 'busy' : approvals.length ? 'waiting' : 'idle'}`} title={running ? 'Running' : approvals.length ? 'Waiting for approval' : 'Idle'} />
        </div>
      </div>
      <div className="tab-chip" title={activeTab.tab?.url}>
        {activeTab.tab?.favIconUrl ? <img src={activeTab.tab.favIconUrl} alt="" width={14} height={14} /> : <span className="favicon-fallback" />}
        <span className="tab-chip-title">{activeTab.tab?.title || 'Untitled'}</span>
        <span className="tab-chip-host">{host}</span>
      </div>
      <nav className="nav" role="tablist">
        {NAV.map((n) => (
          <button key={n.id} type="button" role="tab" aria-selected={page === n.id} className={`nav-item ${page === n.id ? 'active' : ''}`} onClick={() => setPage(n.id)}>
            {n.label}
            {n.id === 'timeline' && approvals.length > 0 && <span className="nav-dot" />}
          </button>
        ))}
      </nav>
    </header>
  );
}
