/**
 * Restart reconciliation for the delegation write-ahead log (M10 rollout
 * gate 2, issue #11). Pure: storage is in ./durableLog.ts.
 *
 * Rules (same as workflow checkpoints, src/workflows/checkpoints.ts):
 *  - an entry with an outcome is replayed and must reproduce exactly;
 *  - an entry with an intent and no outcome (the worker stopped between
 *    them) is never retried. An external-effect command (createRoot,
 *    delegate, acquire, arbitrate, act) becomes `uncertain` (or `refused`
 *    if deterministic validation refuses it, which means it had no effect);
 *    an internal command (tick, release, complete, fail, cancel, resume,
 *    restart, resolveUncertain) is `abandoned`, i.e. not applied;
 *  - a lease touched by an uncertain command is quarantined: it is not
 *    renewed, and no new fence is issued for it, until a person resolves it;
 *  - every agent still running is paused (`restart`), so nothing continues
 *    on its own after a restart;
 *  - reconciliation is idempotent: running it on its own output adds nothing.
 */
import { EXTERNAL_EFFECT_COMMANDS, MultiAgentSimulation, type LogEntry, type SimulationOptions } from './simulation';
import type { AgentId, AgentRole, UncertainRecord } from './types';

export interface ReconcileResult {
  sim: MultiAgentSimulation;
  /** Outcomes to record on entries that had none, ascending by seq. */
  settled: Array<Pick<LogEntry, 'seq' | 'outcome' | 'refusal'>>;
  /** New entries appended by reconciliation (the `restart` command), already settled. */
  appended: LogEntry[];
  /** Commands that became uncertain in this reconciliation. */
  uncertain: UncertainRecord[];
  /** Interrupted internal commands recorded as not applied. */
  abandoned: number[];
  /** Agents paused because the worker restarted. */
  paused: AgentId[];
  changed: boolean;
}

export function reconcileLog(roles: readonly AgentRole[], entries: readonly LogEntry[], options: SimulationOptions = {}, startAt = 0): ReconcileResult {
  const sim = new MultiAgentSimulation(roles, startAt, options);
  const settled: ReconcileResult['settled'] = [];
  const uncertain: UncertainRecord[] = [];
  const abandoned: number[] = [];
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  for (const entry of sorted) {
    if (entry.outcome !== undefined) {
      sim.replayEntry(entry);
      continue;
    }
    if (entry.seq !== sim.log.length + 1) throw new Error(`Delegation log has a gap before seq ${entry.seq}.`);
    if (entry.at !== sim.now) throw new Error(`Delegation log entry ${entry.seq} was recorded at ${entry.at}, not ${sim.now}.`);
    if (EXTERNAL_EFFECT_COMMANDS.has(entry.command.type)) {
      const res = sim.dispatchUncertain(entry.command);
      if (res.ok && res.value) uncertain.push(res.value);
    } else {
      sim.abandon(entry.command);
      abandoned.push(entry.seq);
    }
    const rec = sim.log[sim.log.length - 1]!;
    settled.push({ seq: rec.seq, outcome: rec.outcome, ...(rec.refusal !== undefined && { refusal: rec.refusal }) });
  }
  const appended: LogEntry[] = [];
  let paused: AgentId[] = [];
  if ([...sim.agents.values()].some((a) => a.status === 'running')) {
    const res = sim.dispatch({ type: 'restart' });
    if (res.ok) paused = res.value as AgentId[];
    appended.push(structuredClone(sim.log[sim.log.length - 1]!));
  }
  return { sim, settled, appended, uncertain, abandoned, paused, changed: settled.length > 0 || appended.length > 0 };
}
