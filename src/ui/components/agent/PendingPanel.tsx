import { useState } from 'react';
import type { TaskRecord } from '../../../agent/types';
import { request } from '../../api/client';
import { Button, TextArea } from '../primitives';

/** Whatever the task is waiting for: plan approval, an answer, or confirmation after an uncertain interruption. */
export function PendingPanel({ task, onError }: { task: TaskRecord; onError: (m: string) => void }) {
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const p = task.pending;
  if (!p) return null;
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      setAnswer('');
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (p.kind === 'plan_approval') {
    return (
      <div className="pending" data-testid="plan-approval">
        <div className="pending-title">Review the plan</div>
        <div className="muted small">The agent will follow these steps. Sensitive actions still ask for approval as they happen.</div>
        {task.spec?.readOnly && (
          <div className="small" data-testid="plan-read-only">
            Read-only: the agent may only read pages. Clicking, typing, submitting and navigating are refused.
          </div>
        )}
        <div className="row end">
          <Button variant="ghost" disabled={busy} onClick={() => void act(() => request({ type: 'approvePlan', id: task.id, approved: false }))}>
            Reject
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void act(() => request({ type: 'approvePlan', id: task.id, approved: true }))}>
            Approve plan & start
          </Button>
        </div>
      </div>
    );
  }

  if (p.kind === 'uncertain_resume') {
    return (
      <div className="pending" data-testid="uncertain-resume">
        <div className="pending-title">Check before continuing</div>
        <div className="small">{p.description}</div>
        <div className="row end">
          <Button variant="ghost" disabled={busy} onClick={() => void act(() => request({ type: 'stopTask', id: task.id }))}>
            Stop task
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void act(() => request({ type: 'answerTask', id: task.id, text: 'continue' }))}>
            Continue
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form
      className="pending"
      data-testid="task-question"
      onSubmit={(e) => {
        e.preventDefault();
        if (answer.trim()) void act(() => request({ type: 'answerTask', id: task.id, text: answer }));
      }}
    >
      <div className="pending-title">The agent needs you</div>
      <div className="pending-question">{p.question}</div>
      <TextArea rows={p.listFor ? 4 : 2} value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Your answer" aria-label="Answer" />
      <div className="row end">
        <Button variant="ghost" disabled={busy} onClick={() => void act(() => request({ type: 'stopTask', id: task.id }))}>
          Stop task
        </Button>
        <Button variant="primary" type="submit" disabled={busy || !answer.trim()}>
          Send answer
        </Button>
      </div>
    </form>
  );
}
