import { useEffect, useState } from 'react';
import { useBackground } from '../hooks/useBackground';
import { Badge, Button, Card, Empty } from '../components/primitives';
import { PoolLaunchCard } from '../components/loop/PoolLaunchCard';
import { ControlCentre } from '../components/loop/ControlCentre';
import { LoopConfigForm } from '../components/loop/LoopConfigForm';
import { LoopDashboard } from '../components/loop/LoopDashboard';
import { ProjectRegistryEditor } from '../components/loop/ProjectRegistryEditor';
import { PromptLibraryEditor } from '../components/loop/PromptLibraryEditor';
import { SetupWizard } from '../components/loop/SetupWizard';
import { TabControlCentre } from '../components/loop/TabControlCentre';
import { PROJECT_LABEL, PROJECT_TONE } from '../components/research/labels';

/** The continuous research loop (Milestone 7): ChatGPT coordinates, Perplexity and Gemini research and publish to Drive. */
export function LoopPage() {
  const { loops, refreshLoops } = useBackground();
  const [selected, setSelected] = useState<string | null>(null);
  const [mode, setMode] = useState<'view' | 'create' | 'edit' | 'registry' | 'prompts' | 'wizard' | 'tabs'>('view');

  useEffect(refreshLoops, [refreshLoops]);
  useEffect(() => {
    if (selected || mode !== 'view') return;
    const live = loops.find((p) => p.status === 'awaiting_user') ?? loops.find((p) => p.status === 'running' || p.status === 'paused') ?? loops[0];
    if (live) setSelected(live.id);
  }, [loops, selected, mode]);

  const current = loops.find((p) => p.id === selected);
  return (
    <div className="page">
      {current?.tabOpenWarning && <div className="banner-danger small" role="alert">{current.tabOpenWarning}</div>}
      {mode === 'view' && loops.length > 0 && (
        <ControlCentre
          selectedId={selected}
          onOpen={(id) => {
            setMode('view');
            setSelected(id);
          }}
        />
      )}
      {mode === 'view' && current && <PoolLaunchCard key={current.id} loopId={current.id} />}
      {mode === 'wizard' ? (
        <SetupWizard
          onClose={() => {
            setMode('view');
            refreshLoops();
          }}
          onDone={(loopId) => {
            setMode('view');
            if (loopId) setSelected(loopId);
            refreshLoops();
          }}
        />
      ) : mode === 'tabs' ? (
        <TabControlCentre
          onClose={() => {
            setMode('view');
            refreshLoops();
          }}
        />
      ) : mode === 'registry' ? (
        <ProjectRegistryEditor loops={loops} onClose={() => setMode('view')} />
      ) : mode === 'prompts' ? (
        <PromptLibraryEditor onClose={() => setMode('view')} />
      ) : mode === 'create' || (mode === 'edit' && current) ? (
        <LoopConfigForm
          {...(mode === 'edit' && current && { project: current })}
          onCancel={() => setMode('view')}
          onDone={(p) => {
            setMode('view');
            setSelected(p.id);
            refreshLoops();
          }}
        />
      ) : current ? (
        <LoopDashboard
          key={current.id}
          id={current.id}
          onEdit={() => setMode('edit')}
          onDeleted={() => {
            setSelected(null);
            refreshLoops();
          }}
        />
      ) : (
        <Empty title="Continuous research loop">
          A ChatGPT conversation coordinates the research. The extension types each assignment into your Perplexity and Gemini conversations, checks in Google Drive that both published their documents, then asks ChatGPT for the next assignments.
        </Empty>
      )}
      <Card
        title="Research loops"
        actions={
          mode === 'view' && (
            <>
              <Button size="sm" variant="primary" onClick={() => setMode('wizard')}>
                Set up a project
              </Button>
              <Button size="sm" onClick={() => setMode('tabs')} data-testid="tab-centre-open">
                Tab control centre
              </Button>
              <Button size="sm" onClick={() => setMode('registry')}>
                Researcher pools
              </Button>
              <Button size="sm" onClick={() => setMode('prompts')}>
                Master prompts
              </Button>
              <Button size="sm" onClick={() => setMode('create')}>
                New loop
              </Button>
            </>
          )
        }
      >
        {loops.length === 0 ? (
          <div className="muted">No research loops yet.</div>
        ) : (
          <ul className="task-list">
            {loops.map((p) => (
              <li key={p.id} className={`task-row ${p.id === selected ? 'selected' : ''}`}>
                <button
                  type="button"
                  className="task-row-main"
                  onClick={() => {
                    setMode('view');
                    setSelected(p.id);
                  }}
                >
                  <span className="truncate">{p.config.projectName}</span>
                  <span className="muted small">{new Date(p.createdAt).toLocaleString()}</span>
                </button>
                <Badge tone={PROJECT_TONE[p.status]}>{PROJECT_LABEL[p.status]}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
