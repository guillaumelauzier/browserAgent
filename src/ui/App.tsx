import { AccessBanner } from './components/AccessBanner';
import { ApprovalBar } from './components/ApprovalBar';
import { Header } from './components/Header';
import { BackgroundProvider, useBackground } from './hooks/useBackground';
import { AgentPage } from './pages/AgentPage';
import { HistoryPage } from './pages/HistoryPage';
import { DataPage } from './pages/DataPage';
import { CrmPage } from './pages/CrmPage';
import { BusinessPage } from './pages/BusinessPage';
import { ApplicationsPage } from './pages/ApplicationsPage';
import { ResearchPage } from './pages/ResearchPage';
import { LoopPage } from './pages/LoopPage';
import { WorkflowsPage } from './pages/WorkflowsPage';
import { QaReportsPage } from './pages/QaReportsPage';
import { BrowserTabs } from './components/BrowserTabs';
import { ControlPage } from './pages/ControlPage';
import { InspectorPage } from './pages/InspectorPage';
import { SettingsPage } from './pages/SettingsPage';
import { TimelinePage } from './pages/TimelinePage';
import { DiagnosticsPage } from './pages/DiagnosticsPage';
import { GoogleSetupWizard } from './components/google/GoogleSetupWizard';

function Shell() {
  const { page } = useBackground();
  return (
    <div className="app">
      <Header />
      <main className="main">
        <AccessBanner />
        {page === 'agent' && <AgentPage />}
        {page === 'data' && <DataPage />}
        {page === 'crm' && <CrmPage />}
        {page === 'applications' && <ApplicationsPage />}
        {page === 'business' && <BusinessPage />}
        {page === 'research' && <ResearchPage />}
        {page === 'loop' && <LoopPage />}
        {page === 'workflows' && <WorkflowsPage />}
        {page === 'qa' && <QaReportsPage />}
        {(page === 'control' || page === 'inspector' || page === 'timeline') && <BrowserTabs />}
        {page === 'control' && <ControlPage />}
        {page === 'inspector' && <InspectorPage />}
        {page === 'timeline' && <TimelinePage />}
        {page === 'history' && <HistoryPage />}
        {page === 'settings' && <SettingsPage />}
        {page === 'diagnostics' && <DiagnosticsPage />}
        {page === 'googleSetup' && <GoogleSetupWizard />}
      </main>
      <ApprovalBar />
    </div>
  );
}

export function App() {
  return (
    <BackgroundProvider>
      <Shell />
    </BackgroundProvider>
  );
}
