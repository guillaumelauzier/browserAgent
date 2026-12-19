/**
 * Delegation tree (M10 rollout gate 5, issue #11, ADR-014). Shows the tree a
 * delegating task belongs to, from the background `delegationView` route:
 * each agent's role, grant, budget used and left, held tab leases, status;
 * Stop for a helper's subtree (the existing `stopTask` route: stopping a
 * helper task cancels its subtree in the tree and stops its own helpers);
 * Continue/Stop for uncertain commands (`delegationResolveUncertain`).
 * Free text from the tree (reasons, uncertain messages, domains) is redacted
 * before display. Nothing here changes a grant, budget or lease.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { TaskRecord } from '../../../agent/types';
import type { DelegationView } from '../../../agent/multi/DelegationService';
import type { Budget } from '../../../agent/multi/types';
import { redactUrlsInText } from '../../../security/audit/AuditLog';
import { redactPrivate } from '../../../shared/privacy/redaction';
import { request } from '../../api/client';
import { Badge, Button, type Tone } from '../primitives';
import { STATUS_LABEL } from './status';

export type DelegationAgentView = DelegationView['agents'][number];

/** Text from the tree, as the timeline and audit show it: credentials and tokens scrubbed from URLs, private URLs and ids replaced. */
export const redactForDisplay = (text: string): string => redactPrivate(redactUrlsInText(text));

const AGENT_STATUS: Record<DelegationAgentView['status'], { label: string; tone: Tone }> = {
  running: { label: 'Running', tone: 'accent' },
  awaiting_user: { label: 'Needs you', tone: 'warning' },
  completed: { label: 'Completed', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Stopped', tone: 'neutral' },
};

const ROLE_LABEL: Record<string, string> = { coordinator: 'Coordinator', reader: 'Reader helper', writer: 'Writer helper', researcher: 'Researcher helper' };
const roleLabel = (r: string) => ROLE_LABEL[r] ?? r;

const TERMINAL_AGENT = new Set<DelegationAgentView['status']>(['completed', 'failed', 'cancelled']);

const minutes = (ms: number) => `${Math.round((ms / 60_000) * 10) / 10} min`;

export interface BudgetLine {
  key: keyof Budget;
  label: string;
  used: number;
  granted: number;
  left: number;
  reserved: number;
  text: string;
}

/**
 * Used and left per budget dimension. The ledger charges browser actions; a
 * helper's model calls and active time are enforced on its own task against
 * its reservation (gate 4), so for a helper the larger of the ledger and its
 * task's counters is shown as used.
 */
export function budgetLines(agent: DelegationAgentView, task?: TaskRecord): BudgetLine[] {
  const helperUsed: Partial<Budget> = agent.parentId !== undefined && task ? { actions: task.stats.actions, modelCalls: task.stats.modelCalls, activeMs: task.activeMs ?? 0 } : {};
  const dims: { key: keyof Budget; label: string; fmt: (n: number) => string }[] = [
    { key: 'actions', label: 'Actions', fmt: (n) => String(n) },
    { key: 'modelCalls', label: 'Model calls', fmt: (n) => String(n) },
    { key: 'activeMs', label: 'Active time', fmt: minutes },
  ];
  return dims.map(({ key, label, fmt }) => {
    const granted = agent.granted[key];
    const reserved = agent.reserved[key];
    const used = Math.max(agent.spent[key], helperUsed[key] ?? 0);
    const left = Math.max(0, Math.min(agent.remaining[key], granted - used - reserved));
    const text = `${label}: ${fmt(used)} used of ${fmt(granted)}, ${fmt(left)} left${reserved > 0 ? ` (${fmt(reserved)} reserved for helpers)` : ''}`;
    return { key, label, used, granted, left, reserved, text };
  });
}

/** "in 42 s" / "expired", relative to the view's clock. */
export function expiresIn(expiresAt: number, now: number): string {
  const s = Math.round((expiresAt - now) / 1000);
  return s <= 0 ? 'expired' : `expires in ${s} s`;
}

export interface DelegationTreeViewProps {
  view: DelegationView;
  /** Task records by id (agents' ids are their task ids). */
  tasks: ReadonlyMap<string, TaskRecord>;
  busy: boolean;
  onStop: (agentId: string) => void;
  onResolve: (seq: number, decision: 'continue' | 'stop') => void;
}

function AgentItem({ agent, byParent, props }: { agent: DelegationAgentView; byParent: Map<string, DelegationAgentView[]>; props: DelegationTreeViewProps }) {
  const { view, tasks, busy, onStop } = props;
  const task = tasks.get(agent.id);
  const status = AGENT_STATUS[agent.status];
  const leases = view.leases.filter((l) => l.holder === agent.id);
  const children = byParent.get(agent.id) ?? [];
  const g = agent.grant;
  const quarantined = view.quarantined.filter((r) => leases.some((l) => l.resource === r) || g.tabs.some((t) => `tab:${t}` === r));
  // A helper's subtree can be stopped while it is live; the root is stopped with the task's own Stop.
  const stoppable = agent.parentId !== undefined && !TERMINAL_AGENT.has(agent.status) && (!task || !['completed', 'failed', 'stopped', 'safety_violation'].includes(task.status));
  const headingId = `delegation-agent-${agent.id}`;
  return (
    <li className="delegation-agent" data-testid="delegation-agent" data-role={agent.roleId} data-status={agent.status} aria-labelledby={headingId}>
      <div className="row">
        <strong id={headingId}>{roleLabel(agent.roleId)}</strong>
        <Badge tone={status.tone}>
          <span data-testid="delegation-agent-status">{status.label}</span>
        </Badge>
        {task && task.status !== 'running' && STATUS_LABEL[task.status] !== status.label && <span className="muted small">task: {STATUS_LABEL[task.status]}</span>}
        <span style={{ flex: 1 }} />
        {stoppable && (
          <Button size="sm" variant="danger" disabled={busy} aria-label={`Stop ${roleLabel(agent.roleId).toLowerCase()} and its helpers`} onClick={() => onStop(agent.id)}>
            Stop
          </Button>
        )}
      </div>
      {task && <div className="small truncate" title={redactForDisplay(task.instruction)}>{redactForDisplay(task.spec?.goal ?? task.instruction)}</div>}
      {agent.task && <div className="muted small">Work label: <code>{agent.task}</code></div>}
      <dl className="delegation-facts small">
        <dt>Grant</dt>
        <dd>
          {g.effects.length ? g.effects.join(', ') : 'no effects'}; {g.executionMode} mode; tabs {g.tabs.length ? g.tabs.join(', ') : 'none'}
          {g.domains !== undefined && `; sites ${g.domains.length ? redactForDisplay(g.domains.join(', ')) : 'none'}`}
          {g.maxDelegationDepth > 0 ? `; may delegate ${g.maxDelegationDepth} level(s), up to ${g.maxChildren} at once` : '; cannot delegate'}
          <details>
            <summary>{g.tools.length} tools</summary>
            <span>{g.tools.join(', ')}</span>
          </details>
        </dd>
        <dt>Budget</dt>
        <dd>
          <ul className="delegation-budget" aria-label={`Budget of the ${roleLabel(agent.roleId).toLowerCase()}`}>
            {budgetLines(agent, task).map((b) => (
              <li key={b.key} data-testid={`delegation-budget-${b.key}`}>
                {b.text}
              </li>
            ))}
          </ul>
        </dd>
        <dt>Leases</dt>
        <dd data-testid="delegation-leases">
          {leases.length
            ? leases.map((l) => `${l.resource} (fence ${l.fence}, ${expiresIn(l.expiresAt, view.now)})`).join('; ')
            : 'none held'}
          {quarantined.length > 0 && <span className="result-error"> Held until you decide: {quarantined.join(', ')}.</span>}
        </dd>
      </dl>
      {agent.reason && <div className="muted small">{redactForDisplay(agent.reason)}</div>}
      {children.length > 0 && (
        <ul className="delegation-children" aria-label={`Helpers of the ${roleLabel(agent.roleId).toLowerCase()}`}>
          {children.map((c) => (
            <AgentItem key={c.id} agent={c} byParent={byParent} props={props} />
          ))}
        </ul>
      )}
    </li>
  );
}

/** Pure view of a tree (tested in jsdom); `DelegationPanel` feeds it. */
export function DelegationTreeView(props: DelegationTreeViewProps) {
  const { view, busy, onResolve } = props;
  const byParent = useMemo(() => {
    const m = new Map<string, DelegationAgentView[]>();
    for (const a of view.agents) {
      if (a.parentId === undefined) continue;
      m.set(a.parentId, [...(m.get(a.parentId) ?? []), a]);
    }
    return m;
  }, [view]);
  const roots = view.agents.filter((a) => a.parentId === undefined);
  const live = view.agents.map((a) => `${roleLabel(a.roleId)} ${AGENT_STATUS[a.status].label.toLowerCase()}`).join(', ');
  return (
    <div className="delegation" data-testid="delegation-tree">
      <div className="muted small" role="status" aria-live="polite" data-testid="delegation-summary">
        {view.agents.length} agent{view.agents.length === 1 ? '' : 's'}: {live}.{view.uncertain.length > 0 && ` ${view.uncertain.length} decision${view.uncertain.length === 1 ? '' : 's'} needed.`}
      </div>
      {view.uncertain.map((u) => (
        <div key={u.seq} className="pending" role="group" aria-labelledby={`delegation-uncertain-${u.seq}`} data-testid="delegation-uncertain">
          <div className="pending-title" id={`delegation-uncertain-${u.seq}`}>
            Uncertain delegation command #{u.seq}
          </div>
          <div className="small pending-question">{redactForDisplay(u.message)}</div>
          <div className="muted small">
            It was interrupted before its outcome was saved ({u.commandType}), so it may or may not have taken effect.
            {u.resources.length > 0 && ` ${u.resources.join(', ')} ${u.resources.length === 1 ? 'is' : 'are'} held until you decide.`} Check the page, then continue (it is safe to go on) or stop the
            helpers it touched.
          </div>
          <div className="row end">
            <Button variant="ghost" disabled={busy} aria-label={`Stop after uncertain command ${u.seq}`} onClick={() => onResolve(u.seq, 'stop')}>
              Stop
            </Button>
            <Button variant="primary" disabled={busy} aria-label={`Continue after uncertain command ${u.seq}`} onClick={() => onResolve(u.seq, 'continue')}>
              Continue
            </Button>
          </div>
        </div>
      ))}
      <ul className="delegation-children delegation-root" aria-label="Delegation tree">
        {roots.map((a) => (
          <AgentItem key={a.id} agent={a} byParent={byParent} props={props} />
        ))}
      </ul>
      <div className="muted small">
        Helper results are checked by the coordinator from the helper's own verification; only verified results reach it. With project memory on they are also kept there as unverified
        hypotheses, which you verify or reject in Settings → Project memory.
      </div>
    </div>
  );
}

/**
 * Loads the tree of `task` and reloads it whenever a task of the tree
 * changes. Renders nothing when the task does not delegate (the route
 * returns null, e.g. with delegation off).
 */
export function DelegationPanel({ task, tasks, onError }: { task: TaskRecord; tasks: TaskRecord[]; onError: (m: string) => void }) {
  const [view, setView] = useState<DelegationView | null>(null);
  const [busy, setBusy] = useState(false);
  const treeId = task.delegation?.treeId;
  // Reload when any task of the tree changes (status, counters, pending question).
  const signature = tasks
    .filter((t) => t.delegation?.treeId === treeId)
    .map((t) => `${t.id}:${t.updatedAt}:${t.status}`)
    .sort()
    .join('|');
  const load = useCallback(() => {
    request({ type: 'delegationView', id: task.id })
      .then((v) => setView((v as DelegationView | null) ?? null))
      .catch(() => setView(null));
  }, [task.id]);
  useEffect(load, [load, signature]);
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  if (!treeId || !view) return null;
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      load();
    }
  };
  return (
    <DelegationTreeView
      view={view}
      tasks={byId}
      busy={busy}
      onStop={(agentId) => void act(() => request({ type: 'stopTask', id: agentId }))}
      onResolve={(seq, decision) => void act(() => request({ type: 'delegationResolveUncertain', id: task.id, seq, decision }))}
    />
  );
}
