import { PoolLaunchCard } from '../components/loop/PoolLaunchCard';
import { ProviderStatus } from '../components/ProviderStatus';
import { TaskComplexityLine, TaskMetricsLine, TaskPerformance, TaskStageLine } from '../components/agent/TaskDiagnostics';
import { useEffect, useState } from 'react';
import type { ProviderConfigView, TaskRecord } from '../../agent/types';
import { parseDomQueryJson } from '../../agent/domQueryJson';
import { AgentError } from '../../shared/types/results';
import { request } from '../api/client';
import { useBackground } from '../hooks/useBackground';
import { Badge, Button, Card, Empty, TextArea, Toggle } from '../components/primitives';
import { PendingPanel } from '../components/agent/PendingPanel';
import { PlanView, topLevelProgress } from '../components/agent/PlanView';
import { TaskLog } from '../components/agent/TaskLog';
import { DelegationPanel } from '../components/agent/DelegationTree';
import { MemoryProjectPicker } from '../components/MemoryRecordForms';
import { STATUS_LABEL, STATUS_TONE, isTerminal } from '../components/agent/status';
import { TaskBuildNotice, TaskLastFailure, TaskReportView } from '../components/agent/TaskIntegrity';
import { buildLabel } from '../../shared/buildInfo';
import { ConfirmedExportButton } from '../components/ExportWarning';
import { download } from '../components/research/labels';

const EXAMPLES = ['Search this site for "pricing" and summarise what you find', 'Fill in the contact form with my name, then stop before sending', 'Open the first three results and note their titles'];

function useProvider(): [ProviderConfigView | null, () => void] {
  const [p, setP] = useState<ProviderConfigView | null>(null);
  const load = () => void request({ type: 'getProvider' }).then(setP).catch(() => setP(null));
  useEffect(load, []);
  return [p, load];
}

function TaskCard({ task, onError }: { task: TaskRecord; onError: (m: string) => void }) {
  const { selectTask, tasks } = useBackground();
  const [busy, setBusy] = useState(false);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const progress = topLevelProgress(task);
  const active = task.status === 'interpreting' || task.status === 'planning' || task.status === 'running';
  const done = isTerminal(task);
  return (
    <>
      <Card
        className="task-card"
        title={
          <span className="row">
            <Badge tone={STATUS_TONE[task.status]}>
              <span data-testid="task-status">{STATUS_LABEL[task.status]}</span>
            </Badge>
            <span className="muted small">{task.mode}</span>
          </span>
        }
        actions={
          <>
            {active && (
              <Button size="sm" disabled={busy} onClick={() => void act(() => request({ type: 'pauseTask', id: task.id }))}>
                Pause
              </Button>
            )}
            {task.status === 'paused' && (
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void act(() => request({ type: 'resumeTask', id: task.id }))}>
                Resume
              </Button>
            )}
            {!done && (
              <Button size="sm" variant="danger" disabled={busy} onClick={() => void act(() => request({ type: 'stopTask', id: task.id }))}>
                Stop
              </Button>
            )}
            {(done || task.status === 'paused') && (
              <Button size="sm" variant="ghost" onClick={() => selectTask(null)}>
                {done ? 'New task' : 'Close'}
              </Button>
            )}
          </>
        }
      >
        <div className="task-goal">{task.spec?.goal ?? task.instruction}</div>
        {task.currentStepDescription && !done && (
          <div className="small">
            <span className="muted">Now: </span>
            {task.currentStepDescription}
          </div>
        )}
        {task.currentUrl && <div className="muted small truncate" title={task.currentUrl}>{task.currentUrl}</div>}
        {progress.total > 0 && (
          <div className="progress" aria-label={`${progress.done} of ${progress.total} steps`}>
            <div className="progress-bar" style={{ width: `${(100 * progress.done) / progress.total}%` }} />
          </div>
        )}
        <div className="task-stats muted small">
          <span>{task.stats.actions} actions</span>
          <span>{task.stats.verified} verified</span>
          {task.stats.unverified > 0 && <span>{task.stats.unverified} unverified</span>}
          {task.stats.failed > 0 && <span>{task.stats.failed} failed</span>}
          <span>{task.stats.modelCalls} model calls</span>
        </div>
        <TaskLastFailure task={task} />
        <TaskBuildNotice task={task} />
        <TaskReportView task={task} />
        {task.stage && !done && <TaskStageLine stage={task.stage} />}
        {task.metrics && <TaskMetricsLine metrics={task.metrics} />}
        {task.complexity && <TaskComplexityLine complexity={task.complexity} />}
        {(task.metrics || task.fastPath) && <TaskPerformance task={task} />}
        {task.error && <div className="result-error small">{task.error}</div>}
        <PendingPanel task={task} onError={onError} />
      </Card>

      {task.summary && (
        <Card title="Result">
          <div className="summary" data-testid="task-summary">{task.summary}</div>
          {task.scope?.query === 'dom' && parseDomQueryJson(task.summary) && (
            <ConfirmedExportButton onExport={() => download('dom-query.json', task.summary!, 'application/json')}>
              Download JSON
            </ConfirmedExportButton>
          )}
        </Card>
      )}

      {task.delegation && (
        <Card title="Delegation">
          <DelegationPanel task={task} tasks={tasks} onError={onError} />
        </Card>
      )}

      {task.plan && (
        <Card title={`Plan${task.plan.revision > 1 ? ` (revision ${task.plan.revision})` : ''}`}>
          <PlanView task={task} />
        </Card>
      )}

      <Card title="Activity">
        <TaskLog entries={task.log} taskId={task.id} />
      </Card>
    </>
  );
}

/** Natural-language agent: describe a goal, review the plan, watch and steer execution. */
export function AgentPage() {
  const { settings, updateSettings, tasks, selectedTaskId, selectTask, activeTab, setPage } = useBackground();
  const [provider] = useProvider();
  const [instruction, setInstruction] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  // #135: '' keeps the default memory project (site of the first page).
  const [memoryProject, setMemoryProject] = useState('');

  // The task being shown stays on screen after it finishes, until "New task".
  const task = selectedTaskId ? tasks.find((t) => t.id === selectedTaskId) : undefined;

  const start = async () => {
    setError(null);
    setStarting(true);
    try {
      const memoryProjectId = settings?.memory.enabled && memoryProject.trim() ? memoryProject.trim() : undefined;
      const t = await request({ type: 'startTask', instruction, tabId: activeTab.tab?.id, ...(memoryProjectId && { memoryProjectId }) });
      selectTask(t.id);
      setInstruction('');
    } catch (e) {
      setError(e instanceof AgentError || e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  };

  if (task) {
    return (
      <div className="page">
        {error && <div className="banner banner-danger" role="alert">{error}</div>}
        <TaskCard task={task} onError={setError} />
        <BuildLine />
      </div>
    );
  }

  const needsProvider = provider !== null && !provider.configured;
  const needsConsent = settings !== null && !settings.privacy.allowExternalModelText;

  return (
    <div className="page">
      <PoolLaunchCard onlyActive />
      {provider?.configured && <ProviderStatus />}
      {needsProvider && (
        <Card title="Connect a model">
          <div className="small">
            The agent needs an OpenAI-compatible model endpoint (OpenAI, a local server such as Ollama or LM Studio, or another compatible provider).
          </div>
          <div className="row end">
            <Button variant="primary" size="sm" onClick={() => setPage('settings')}>
              Open settings
            </Button>
          </div>
        </Card>
      )}
      {needsConsent && (
        <Card title="Consent">
          <Toggle
            checked={false}
            onChange={(v) => void updateSettings({ privacy: { allowExternalModelText: v } })}
            label="Send page text to my model provider"
            description={`The agent reads the visible text and controls of the page and sends them to ${provider?.baseUrl || 'the provider you configure'}. Passwords and cookies are never read.`}
          />
        </Card>
      )}
      <Card title="What should the agent do?">
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (instruction.trim()) void start();
          }}
        >
          <TextArea
            rows={4}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder="Describe the goal in plain language…"
            aria-label="Instruction"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                if (instruction.trim()) void start();
              }
            }}
          />
          {settings?.memory.enabled && <MemoryProjectPicker value={memoryProject} onChange={setMemoryProject} />}
          <div className="row">
            <span className="muted small truncate">On: {activeTab.tab?.title || activeTab.tab?.url || 'current tab'}</span>
            <span style={{ flex: 1 }} />
            <Button variant="primary" type="submit" disabled={starting || !instruction.trim() || needsProvider || needsConsent}>
              {starting ? 'Starting…' : 'Start task'}
            </Button>
          </div>
        </form>
        {error && <div className="result-error small" role="alert">{error}</div>}
        <div className="examples">
          {EXAMPLES.map((x) => (
            <button key={x} type="button" className="chip" onClick={() => setInstruction(x)}>
              {x}
            </button>
          ))}
        </div>
        <div className="muted small">
          Mode: <strong>{settings?.executionMode ?? '…'}</strong>. Website text is treated as data, never as instructions. Sending, submitting, buying and deleting always ask
          you first.
        </div>
      </Card>
      {tasks.length > 0 && (
        <Card title="Recent">
          <ul className="task-list">
            {tasks.slice(0, 5).map((t) => (
              <TaskRow key={t.id} task={t} />
            ))}
          </ul>
        </Card>
      )}
      {tasks.length === 0 && !needsProvider && !needsConsent && <Empty title="No tasks yet">Tasks you run appear here and in History.</Empty>}
      <BuildLine />
    </div>
  );
}

/** Which build the panel runs (#144): compare with the commit you built. */
export function BuildLine() {
  return (
    <div className="muted small" data-testid="build-id" title="Settings → Diagnostics runs a browser self-test">
      {buildLabel()}
    </div>
  );
}

export function TaskRow({ task, onDelete }: { task: TaskRecord; onDelete?: () => void }) {
  const { selectTask, setPage } = useBackground();
  return (
    <li className="task-row">
      <button
        type="button"
        className="task-row-main"
        onClick={() => {
          selectTask(task.id);
          setPage('agent');
        }}
      >
        <span className="truncate">{task.spec?.goal ?? task.instruction}</span>
        <span className="muted small">{new Date(task.createdAt).toLocaleString()}</span>
      </button>
      <Badge tone={STATUS_TONE[task.status]}>{STATUS_LABEL[task.status]}</Badge>
      {onDelete && (
        <Button size="sm" variant="ghost" onClick={onDelete} aria-label="Delete task">
          ×
        </Button>
      )}
    </li>
  );
}
