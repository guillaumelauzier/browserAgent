import { useState } from 'react';
import type { TaskRecord } from '../../../agent/types';
import { request } from '../../api/client';
import { CHALLENGE_LABEL } from '../../../shared/util/challengeHosts';
import { Button, TextArea } from '../primitives';

/** Whatever the task is waiting for: plan approval, an answer, confirmation after an uncertain interruption, or human verification (#157). */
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

  if (p.kind === 'verification') {
    const since = new Date(p.detectedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return (
      <div className="pending" data-testid="verification-pending" role="alert">
        <div className="pending-title">Human verification required</div>
        <div className="small">
          {p.origin} is showing a verification check ({CHALLENGE_LABEL[p.challenge]}) since {since}. The task is paused with its progress kept, and nothing is sent to the page. BrowserAgent never interacts with the check:
          complete it in the tab yourself.
        </div>
        <div className="muted small" data-testid="verification-note">
          {p.note ?? (p.repeated ? 'The site asked again soon after an earlier verification: press Continue when you are ready.' : 'The task continues once the check is gone (or press Continue).')}
        </div>
        <div className="row end">
          <Button variant="ghost" disabled={busy} onClick={() => void act(() => request({ type: 'stopTask', id: task.id }))}>
            Stop task
          </Button>
          {p.tabId !== undefined && (
            <Button variant="ghost" disabled={busy} onClick={() => void act(() => request({ type: 'showVerificationTab', id: task.id }))}>
              Show tab
            </Button>
          )}
          <Button variant="primary" disabled={busy} data-testid="verification-continue" onClick={() => void act(() => request({ type: 'answerTask', id: task.id, text: 'continue' }))}>
            I completed it — continue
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
