import { useState } from 'react';
import { ASSIGNMENT_STATUS_LABEL, SESSION_LABEL, type LoopAssignment, type LoopProjectView } from '../../../research/loop/types';
import type { UiRequest } from '../../../shared/types/messages';
import { Badge, Button, Card, Input, Select } from '../primitives';

/**
 * Exact mode (P0 "Exact Continuous Research Loop"): the coordinator's prompts
 * as they were mapped to researchers, in dispatch order, and the controls the
 * owner uses for a held assignment. Prompt text is shown locally only.
 */
export function ExactWaveCard({ view, busy, act }: { view: LoopProjectView; busy: boolean; act: (r: UiRequest, c?: string) => Promise<void> }) {
  const p = view.project;
  const round = view.rounds.find((r) => r.id === p.currentRoundId);
  const list = view.assignments.filter((a) => a.roundId === p.currentRoundId && a.exact).sort((a, b) => a.order - b.order);
  // The finished wave's documents are checked again before "Next": one that no longer passes needs the owner here.
  const earlier = view.assignments.filter((a) => a.roundId !== p.currentRoundId && a.exact?.documentProblem && view.rounds.some((r) => r.id === a.roundId && !!round && r.seq === round.seq - 1)).sort((a, b) => a.order - b.order);
  return (
    <Card title="Exact mode — coordinator prompts">
      <div data-testid="loop-exact">
      <p className="muted">
        Mode: exact · dispatch: {p.config.dispatchMode === 'rolling' ? 'rolling' : 'sequential'}. Each prompt is typed exactly as ChatGPT wrote it. The coordinator receives &quot;Next&quot; after Drive verification and the configured register check.
      </p>
      {round?.exact && (
        <p className="muted" data-testid="loop-exact-source">
          Wave {round.seq}: {SOURCE_LABEL[round.exact.source]}
          {round.exact.format && ` · ${round.exact.format.replace('_', ' ')}`}
          {round.exact.allSubmittedAt && ' · all prompts submitted and verified'}
          {round.exact.prefetchNext && !round.exact.prefetchNext.usedByRoundId && !round.exact.prefetch && !round.exact.prefetchDiscarded && ' · "Next" sent early (prefetch); its reply is held until this wave is verified'}
          {round.exact.prefetch && !round.exact.prefetch.usedByRoundId && ` · next prompts held locally (${round.exact.prefetch.prompts} prompt(s)), dispatched only after this wave is verified`}
          {round.exact.prefetchUnusable && ` · the reply to the early "Next" has no usable prompts (${round.exact.prefetchUnusable.reason}); handled after this wave`}
          {round.exact.prefetchDiscarded && ` · prefetch discarded: ${round.exact.prefetchDiscarded.reason}`}
        </p>
      )}
      {!list.length && <p className="muted">No prompts recorded for this wave yet.</p>}
      {earlier.length > 0 && !round?.exact?.recordedAt && (
        <>
          <p className="strong">Previous wave: documents that need you before &quot;Next&quot;</p>
          <ol className="stack" data-testid="loop-exact-earlier">
            {earlier.map((a) => (
              <ExactRow key={a.id} a={a} view={view} busy={busy} act={act} />
            ))}
          </ol>
        </>
      )}
      <ol className="stack" data-testid="loop-exact-mapping">
        {list.map((a) => (
          <ExactRow key={a.id} a={a} view={view} busy={busy} act={act} />
        ))}
      </ol>
      </div>
    </Card>
  );
}

function ExactRow({ a, view, busy, act }: { a: LoopAssignment; view: LoopProjectView; busy: boolean; act: (r: UiRequest, c?: string) => Promise<void> }) {
  const x = a.exact!;
  const [show, setShow] = useState(!!x.hold);
  const [target, setTarget] = useState('');
  const [link, setLink] = useState('');
  const usable = (view.exactRoster ?? []).filter((r) => r.usable);
  return (
    <li data-testid={`loop-exact-${x.index}`}>
      <div className="row">
        <span className="strong">#{x.index + 1}</span>
        <span>→ {x.researcherLabel ?? 'Unassigned'}</span>
        {x.identifier && <span className="muted">(written: {x.identifier})</span>}
        <Badge tone={x.hold || x.documentProblem ? 'warning' : a.status === 'completed' ? 'success' : x.skipped ? 'neutral' : 'accent'}>{x.skipped ? 'Skipped' : x.hold || x.documentProblem ? 'Needs you' : ASSIGNMENT_STATUS_LABEL[a.status]}</Badge>
        {x.submitVerified && <span className="muted">· submitted exactly once{x.submitVerified.via === 'owner' ? ' (you confirmed)' : ''}</span>}
        {a.artifact && <span className="muted">· {a.artifact.name}</span>}
        <Button size="sm" variant="ghost" onClick={() => setShow(!show)}>
          {show ? 'Hide prompt' : 'Show prompt'}
        </Button>
      </div>
      {x.hold && (
        <div className="pending" role="alert" data-testid={`loop-exact-hold-${x.index}`}>
          {x.hold.reason}
        </div>
      )}
      {x.documentProblem && (
        <div className="pending" role="alert" data-testid={`loop-exact-document-${x.index}`}>
          {x.documentProblem.reason}
        </div>
      )}
      {x.documentProblem?.changed && (
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void act({ type: 'loopExactResolve', assignmentId: a.id, action: { kind: 'pick', fileId: x.documentProblem!.fileId } }, `Read "${a.artifact?.name ?? 'the document'}" first. Accept its current version for this wave? It is checked in Drive again.`)}>
          Accept the current version
        </Button>
      )}
      {!x.hold && a.error && a.status !== 'completed' && <p className="muted small">{a.error}</p>}
      {show && <pre className="prompt-text" data-testid={`loop-exact-prompt-${x.index}`}>{a.prompt}</pre>}
      {x.hold?.kind === 'mapping' && (
        <div className="row">
          <Select value={target} onChange={(e) => setTarget(e.target.value)} aria-label={`Researcher for prompt ${x.index + 1}`}>
            <option value="">Choose a researcher…</option>
            {usable.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
          </Select>
          <Button size="sm" variant="primary" disabled={busy || !target} onClick={() => void act({ type: 'loopExactResolve', assignmentId: a.id, action: { kind: 'assign', researcherId: target } })}>
            Assign and dispatch
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act({ type: 'loopExactResolve', assignmentId: a.id, action: { kind: 'skip' } }, 'Do not dispatch this prompt to anyone?')}>
            Do not dispatch
          </Button>
        </div>
      )}
      {(x.hold?.kind === 'submitted_mismatch' || x.hold?.kind === 'send_unconfirmed') && (
        <Button size="sm" disabled={busy} onClick={() => void act({ type: 'loopExactResolve', assignmentId: a.id, action: { kind: 'recheck_submission' } })}>
          Recheck posted prompt
        </Button>
      )}
      {x.hold?.kind === 'submitted_mismatch' && (
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void act({ type: 'loopExactResolve', assignmentId: a.id, action: { kind: 'accept_submitted' } }, `Check ${x.researcherLabel ?? SESSION_LABEL[a.agent]}'s conversation first. Is the prompt there exactly as written?`)}>
          The prompt is there as written
        </Button>
      )}
      {x.hold?.kind === 'send_unconfirmed' && (
        <div className="row">
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void act({ type: 'loopExactResolve', assignmentId: a.id, action: { kind: 'confirm_sent' } }, `Check ${x.researcherLabel ?? SESSION_LABEL[a.agent]}'s conversation first. Is the prompt there? It will not be typed again.`)}>
            The prompt is there (do not send)
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act({ type: 'loopExactResolve', assignmentId: a.id, action: { kind: 'confirm_not_sent' } }, `Check ${x.researcherLabel ?? SESSION_LABEL[a.agent]}'s conversation first. The prompt is NOT there and should be typed once?`)}>
            It is not there (type it once)
          </Button>
        </div>
      )}
      {(x.hold?.kind === 'attribution' || x.documentProblem || ((a.status === 'timed_out' || a.status === 'waiting_for_publication') && a.researchDoneAt)) && (
        <div className="stack">
          {x.hold?.candidates?.map((c) => (
            <div className="row" key={c.id}>
              <span>{c.name}</span>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act({ type: 'loopExactResolve', assignmentId: a.id, action: { kind: 'pick', fileId: c.id } })}>
                This is the document
              </Button>
            </div>
          ))}
          <div className="row">
            <Input value={link} onChange={(e) => setLink(e.target.value)} aria-label={`Document link for prompt ${x.index + 1}`} placeholder="https://docs.google.com/document/d/…" />
            <Button size="sm" variant="ghost" disabled={busy || !link.trim()} onClick={() => void act({ type: 'loopAttest', assignmentId: a.id, url: link })}>
              Use this document (checked in Drive)
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}

const SOURCE_LABEL: Record<NonNullable<LoopProjectView['rounds'][number]['exact']>['source'], string> = {
  import: 'imported by the owner from the coordinator reply',
  latest: "read from the coordinator's latest reply",
  next: 'reply to "Next"',
  prefetch: 'reply to the "Next" sent early during the previous wave, held until that wave was verified (prefetch)',
  rollover: "the new coordinator's reply after the rollover",
};
