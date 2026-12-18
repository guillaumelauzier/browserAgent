import { useEffect, useState } from 'react';
import { useBackground } from '../hooks/useBackground';
import { Badge, Button, Card, Empty } from '../components/primitives';
import { ProjectForm } from '../components/research/ProjectForm';
import { ProjectView } from '../components/research/ProjectView';
import { PROJECT_LABEL, PROJECT_TONE } from '../components/research/labels';

/** Multi-model research: projects, rounds, answers and reports (Milestone 6). */
export function ResearchPage() {
  const { researchProjects: projects, refreshResearch } = useBackground();
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  useEffect(refreshResearch, [refreshResearch]);
  // Open the project that needs attention, or the latest active one.
  useEffect(() => {
    if (selected || creating) return;
    const live = projects.find((p) => p.status === 'awaiting_user') ?? projects.find((p) => p.status === 'running' || p.status === 'paused');
    if (live) setSelected(live.id);
  }, [projects, selected, creating]);

  return (
    <div className="page">
      {creating ? (
        <ProjectForm
          onCancel={() => setCreating(false)}
          onCreated={(p) => {
            setCreating(false);
            setSelected(p.id);
            refreshResearch();
          }}
        />
      ) : selected && projects.some((p) => p.id === selected) ? (
        <ProjectView
          key={selected}
          id={selected}
          onDeleted={() => {
            setSelected(null);
            refreshResearch();
          }}
        />
      ) : (
        <Empty title="Multi-model research">
          A coordinator model splits your question into requests for researcher models, reviews their answers over several rounds, and writes a report. You approve each round
          before it is sent.
        </Empty>
      )}
      <Card
        title="Research projects"
        actions={
          !creating && (
            <Button size="sm" variant="primary" onClick={() => setCreating(true)}>
              New project
            </Button>
          )
        }
      >
        {projects.length === 0 ? (
          <div className="muted">No projects yet.</div>
        ) : (
          <ul className="task-list">
            {projects.map((p) => (
              <li key={p.id} className={`task-row ${p.id === selected ? 'selected' : ''}`}>
                <button
                  type="button"
                  className="task-row-main"
                  onClick={() => {
                    setCreating(false);
                    setSelected(p.id);
                  }}
                >
                  <span className="truncate">{p.title}</span>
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
