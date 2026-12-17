import { useBackground } from '../hooks/useBackground';
import { Button, Card, Empty } from '../components/primitives';

/** Placeholder for the natural-language agent (Milestone 2). */
export function AgentPage() {
  const { setPage } = useBackground();
  return (
    <div className="page">
      <Card>
        <Empty title="The AI agent arrives in Milestone 2">
          The browser control engine is ready. Natural-language tasks, planning and the chat interface are next. Meanwhile, drive the browser directly from the
          Control and Inspector tabs.
        </Empty>
        <div className="row center">
          <Button variant="primary" onClick={() => setPage('control')}>
            Open Control
          </Button>
          <Button onClick={() => setPage('inspector')}>Open Inspector</Button>
        </div>
      </Card>
    </div>
  );
}
