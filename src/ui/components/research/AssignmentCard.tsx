import { useState } from 'react';
import type { ResearchAssignment, ResearchProjectStatus, ResearchResponse, ResearchSessionView } from '../../../research/types';
import { request } from '../../api/client';
import { Badge, Button, TextArea } from '../primitives';
import { STATE_LABEL, STATE_TONE, errText } from './labels';

const OPEN: ResearchAssignment['state'][] = ['pending', 'needs_user', 'uncertain', 'failed', 'incomplete'];
const RESENDABLE: ResearchAssignment['state'][] = ['needs_user', 'uncertain', 'failed', 'incomplete'];
const FINISH: Record<ResearchResponse['finishReason'], string> = { stop: '', manual: 'pasted by you', length: 'cut off (length limit)', content_filter: 'filtered by the platform', other: 'did not finish normally' };

interface Props {
  assignment: ResearchAssignment;
  response?: ResearchResponse;
  label: string;
  session?: ResearchSessionView;
  projectStatus: ResearchProjectStatus;
  onError: (m: string) => void;
}

/** One request to a session (researcher or coordinator) with its answer and the actions its state allows. */
export function AssignmentCard({ assignment: a, response, label, session, projectStatus, onError }: Props) {
  const [paste, setPaste] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const active = projectStatus === 'running' || projectStatus === 'awaiting_user';
  const usable = active || projectStatus === 'paused';
  const coordinator = a.kind === 'coordinate';
  const manual = session?.transport === 'manual';

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      onError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const copyForRelay = () =>
    act(async () => {
      const r = await request({ type: 'researchAssignmentRelayText', id: a.id });
      await navigator.clipboard.writeText(r.text);
      setNote(
        r.recapped
          ? `Copied, with ${r.recapped} earlier exchange(s) this conversation has not seen${r.firstMessage ? ' and the instructions' : ''}. Paste it into the conversation.`
          : r.firstMessage
            ? 'Copied, with the instructions for this first message. Paste it into the conversation.'
            : 'Copied. Paste it into the conversation.',
      );
    });

  const resend = () => {
    const uncertain = a.state === 'uncertain';
    if (uncertain && !confirm(`${label} may already have received this request. Send it again? It may be answered (and billed) twice.`)) return;
    void act(() => request({ type: 'researchAssignmentResend', id: a.id, confirmDuplicate: uncertain }));
  };

  return (
    <div className={`assignment assignment-${a.state}`} data-testid={coordinator ? 'coordinator-turn' : 'assignment'}>
      <div className="row between">
        <strong className="truncate">{coordinator ? `Coordinator · ${label}` : label}</strong>
        <Badge tone={STATE_TONE[a.state]}>{STATE_LABEL[a.state]}</Badge>
      </div>
      {coordinator ? (
        <details>
          <summary className="small muted">Message to the coordinator</summary>
          <pre className="answer">{a.prompt}</pre>
        </details>
      ) : (
        <div className="prompt">{a.prompt}</div>
      )}
      {a.error && <div className={`small ${a.state === 'failed' ? 'result-error' : 'warning-text'}`}>{a.error}</div>}
      {a.overflow && (
        <div className="small" data-testid="context-overflow">
          <Badge tone="warning">Context overflow</Badge> {a.overflow.measuredChars.toLocaleString()} characters
          {a.overflow.measuredTokens !== undefined && ` · ~${a.overflow.measuredTokens.toLocaleString()} tokens (estimated)`}
          {a.overflow.source === 'provider' ? ' · refused by the platform' : [a.overflow.budgetChars && `budget ${a.overflow.budgetChars.toLocaleString()} characters`, a.overflow.budgetTokens && `budget ${a.overflow.budgetTokens.toLocaleString()} tokens`].filter(Boolean).map((t) => ` · ${t}`).join('')}
        </div>
      )}
      {a.providerReply && (
        <details>
          <summary className="small muted">Platform reply (HTTP {a.providerReply.httpStatus}, kept on this device)</summary>
          <pre className="answer">{a.providerReply.body}</pre>
        </details>
      )}
      {response && (
        <div className="answer-block">
          <div className="small muted">
            Answer{FINISH[response.finishReason] && ` · ${FINISH[response.finishReason]}`}
            {response.usage && ` · ${(response.usage.promptTokens ?? 0) + (response.usage.completionTokens ?? 0)} tokens`}
          </div>
          <pre className="answer" data-testid="answer">{response.text || '(empty)'}</pre>
          {response.citations?.length ? (
            <details>
              <summary className="small muted">{response.citations.length} source(s)</summary>
              <ul className="citations">
                {response.citations.map((c) => (
                  <li key={c}>
                    <a href={c} target="_blank" rel="noopener noreferrer">
                      {c}
                    </a>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      )}
      {note && <div className="small muted" role="status">{note}</div>}

      {usable && OPEN.includes(a.state) && (
        <div className="row end wrap">
          {(manual || a.state !== 'pending') && (
            <>
              {session?.conversationUrl && (
                <Button size="sm" variant="ghost" onClick={() => void chrome.tabs.create({ url: session.conversationUrl! })}>
                  Open conversation
                </Button>
              )}
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void copyForRelay()}>
                Copy prompt
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPaste(paste === null ? '' : null)}>
                Paste answer
              </Button>
            </>
          )}
          {active && !manual && RESENDABLE.includes(a.state) && (
            <Button size="sm" disabled={busy} onClick={resend}>
              Send again
            </Button>
          )}
          {!coordinator && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(() => request({ type: 'researchAssignmentSkip', id: a.id }))}>
              Skip
            </Button>
          )}
        </div>
      )}
      {a.state === 'sending' && (
        <div className="row end">
          <Button size="sm" variant="ghost" onClick={() => void act(() => request({ type: 'researchAssignmentCancel', id: a.id }))}>
            Stop waiting
          </Button>
        </div>
      )}
      {paste !== null && (
        <form
          className="paste"
          onSubmit={(e) => {
            e.preventDefault();
            void act(async () => {
              await request({ type: 'researchAssignmentSubmit', id: a.id, text: paste });
              setPaste(null);
              setNote(null);
            });
          }}
        >
          <TextArea rows={6} value={paste} onChange={(e) => setPaste(e.target.value)} aria-label={`Answer from ${label}`} placeholder="Paste the complete answer" />
          <div className="row end">
            <Button size="sm" variant="ghost" type="button" onClick={() => setPaste(null)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" type="submit" disabled={busy || !paste.trim()}>
              Save answer
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
