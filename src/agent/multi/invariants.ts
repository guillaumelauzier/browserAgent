/**
 * Tree-wide invariants of the delegation model (M10, issue #11). Returns a
 * list of human-readable violations; an empty list means the state is sound.
 * Tests run this after every step of scripted and seeded fault-injection
 * scenarios; a future runtime should run it in debug builds and audits.
 */
import { BUDGET_KEYS, TERMINAL_AGENT_STATUSES, type AgentNode, type Budget } from './types';
import { addBudget, remaining, ZERO_BUDGET } from './budget';
import { checkDelegatedGrant } from './capabilities';
import { isLive } from './leases';
import type { MultiAgentSimulation } from './simulation';
import { DENIAL_CLASSES, NON_RETRYABLE_DISPOSITIONS } from './childOutcomes';
import { recoveryTierOf } from '../recovery/failureTaxonomy';
import { currentEvidence, insufficientEvidence } from '../../storage/memory/records';

const eq = (a: Budget, b: Budget) => BUDGET_KEYS.every((k) => a[k] === b[k]);
const show = (b: Budget) => `{actions:${b.actions}, modelCalls:${b.modelCalls}, activeMs:${b.activeMs}}`;

export function checkInvariants(sim: MultiAgentSimulation): string[] {
  const v: string[] = [];
  const terminal = (a: AgentNode) => TERMINAL_AGENT_STATUSES.includes(a.status);
  const nodes = [...sim.agents.values()];

  for (const a of nodes) {
    const parent = a.parentId !== undefined ? sim.agents.get(a.parentId) : undefined;
    // 1. No child expands permissions beyond its parent.
    if (parent) {
      const exp = checkDelegatedGrant(parent.grant, a.grant);
      if (exp) v.push(`${a.id}: grant exceeds parent ${parent.id}: ${exp.message}`);
      if (a.depth !== parent.depth + 1) v.push(`${a.id}: depth ${a.depth} is not parent depth + 1`);
      // 2. Cancellation cascades: nothing runs under a finished parent.
      if (terminal(parent) && !terminal(a)) v.push(`${a.id}: still ${a.status} under ${parent.status} parent ${parent.id}`);
      // 3. Failure propagates through `fail` parents.
      const policy = a.failurePolicy ?? parent.onChildFailure;
      if (a.status === 'failed' && policy === 'fail' && parent.status !== 'failed') {
        v.push(`${a.id}: failed but parent ${parent.id} (failure policy fail) is ${parent.status}`);
      }
    } else if (a.parentId !== undefined) {
      v.push(`${a.id}: parent ${a.parentId} does not exist`);
    }
    // 4. Budget ledger is non-negative and reservations match live children.
    const rem = remaining(a.budget);
    for (const k of BUDGET_KEYS) if (rem[k] < 0) v.push(`${a.id}: negative remaining ${k} (${rem[k]})`);
    const liveChildren = a.children.map((c) => sim.agents.get(c)!).filter((c) => !terminal(c));
    const expectedReserved = liveChildren.reduce((s, c) => addBudget(s, c.budget.granted), { ...ZERO_BUDGET });
    if (!eq(a.budget.reserved, expectedReserved)) v.push(`${a.id}: reserved ${show(a.budget.reserved)} != live children ${show(expectedReserved)}`);
    if (liveChildren.length > a.grant.maxChildren) v.push(`${a.id}: ${liveChildren.length} live children exceed maxChildren ${a.grant.maxChildren}`);
  }

  // 5. Budget conservation per tree: what the user granted the root equals
  //    everything spent plus what is still available at live (or root) agents.
  for (const root of nodes.filter((a) => a.parentId === undefined)) {
    const tree: AgentNode[] = [];
    const stack = [root];
    while (stack.length) {
      const n = stack.pop()!;
      tree.push(n);
      for (const c of n.children) stack.push(sim.agents.get(c)!);
    }
    let accounted = { ...ZERO_BUDGET };
    for (const n of tree) {
      accounted = addBudget(accounted, n.budget.spent);
      if (n === root || !terminal(n)) accounted = addBudget(accounted, remaining(n.budget));
    }
    // A live agent's own grant is inside its parent's reservation, so count
    // its remaining once; terminal agents have returned theirs.
    if (!eq(accounted, root.budget.granted)) v.push(`tree ${root.id}: granted ${show(root.budget.granted)} != spent + available ${show(accounted)}`);
  }

  // 6. Leases: one live holder, holder is live and was granted the resource,
  //    fences match the last one issued.
  for (const [resource, lease] of sim.leases.leases) {
    if (lease.resource !== resource) v.push(`lease key ${resource} != ${lease.resource}`);
    if (sim.leases.fences.get(resource) !== lease.fence) v.push(`${resource}: fence ${lease.fence} is not the latest issued`);
    if (!isLive(lease, sim.now)) continue;
    const holder = sim.agents.get(lease.holder);
    if (!holder || terminal(holder)) v.push(`${resource}: leased by finished agent ${lease.holder}`);
    else {
      const tab = /^tab:(\d+)$/.exec(resource);
      const ok = tab ? holder.grant.tabs.includes(Number(tab[1])) : holder.grant.resources.includes(resource);
      if (!ok) v.push(`${resource}: holder ${holder.id} was not granted it`);
    }
  }
  // 7. Role limits (ADR-014 D1/D3): resource count and one live exclusive holder per resource.
  const exclusiveHolders = new Map<string, string>();
  for (const a of nodes) {
    const role = sim.role(a.roleId);
    if (!role) {
      v.push(`${a.id}: unknown role ${a.roleId}`);
      continue;
    }
    if (role.maxResources !== undefined && a.grant.resources.length > role.maxResources) v.push(`${a.id}: ${a.grant.resources.length} resources exceed role ${role.id} limit ${role.maxResources}`);
    if (!role.exclusiveResources || terminal(a)) continue;
    for (const r of a.grant.resources) {
      const other = exclusiveHolders.get(r);
      if (other) v.push(`${r}: held by exclusive agents ${other} and ${a.id}`);
      else exclusiveHolders.set(r, a.id);
    }
  }

  // 8. Uncertain commands: their live agents stay paused, and no fence newer
  //    than the uncertain one is issued for a quarantined resource.
  for (const [seq, rec] of sim.uncertain) {
    if (rec.seq !== seq) v.push(`uncertain record key ${seq} != ${rec.seq}`);
    for (const id of rec.agents) if (sim.agents.get(id)?.status === 'running') v.push(`${id}: running with unresolved uncertain command #${seq}`);
    for (const r of rec.resources) {
      if (sim.quarantine.get(r) === undefined) v.push(`${r}: not quarantined despite uncertain command #${seq}`);
      if ((sim.leases.fences.get(r) ?? 0) !== rec.fences[r]) v.push(`${r}: fence moved from ${rec.fences[r]} to ${sim.leases.fences.get(r)} while #${seq} is uncertain`);
    }
  }
  for (const [r, seq] of sim.quarantine) if (!sim.uncertain.has(seq)) v.push(`${r}: quarantined by resolved or unknown command #${seq}`);

  // 9. Classified child failures (gate 3): the disposition follows from the
  //    M8 class, retries stay within the limit, and denied or uncertain work
  //    is never delegated again by the same parent.
  for (const a of nodes) {
    const failures = a.failures ?? [];
    failures.forEach((f, i) => {
      if (f.tier !== recoveryTierOf(f.class)) v.push(`${a.id}: failure ${i} has tier ${f.tier}, not ${recoveryTierOf(f.class)}`);
      if (f.class === 'uncertain_effect' && f.effect !== 'possible') v.push(`${a.id}: failure ${i} is uncertain_effect with effect ${f.effect}`);
      if ((f.effect === 'possible') !== (f.disposition === 'uncertain')) v.push(`${a.id}: failure ${i} with effect ${f.effect} has disposition ${f.disposition}`);
      if (f.effect === 'none' && DENIAL_CLASSES.includes(f.class) !== (f.disposition === 'denied')) v.push(`${a.id}: failure ${i} (${f.class}) has disposition ${f.disposition}`);
      if (f.disposition === 'retry' && (f.tier !== 'deterministic' || !f.retrySafe)) v.push(`${a.id}: failure ${i} (${f.class}) was retried without being retry-safe`);
      if ((f.disposition === 'denied' || f.disposition === 'role_policy') && i < failures.length - 1) v.push(`${a.id}: failure ${i} (${f.disposition}) was followed by more work`);
    });
    const retries = failures.filter((f) => f.disposition === 'retry').length;
    if (retries > sim.maxChildRetries) v.push(`${a.id}: ${retries} retries exceed ${sim.maxChildRetries}`);
    const last = failures.at(-1);
    if (last && (last.disposition === 'denied' || last.disposition === 'role_policy') && a.status !== 'failed') v.push(`${a.id}: ${last.disposition} failure but status ${a.status}`);
    if (last?.disposition === 'uncertain' && a.status === 'failed') v.push(`${a.id}: uncertain failure recorded as failed`);
    const seen = new Map<string, string>();
    for (const c of a.children.map((id) => sim.agents.get(id)!)) {
      if (c.task === undefined) continue;
      const twin = a.children.map((id) => sim.agents.get(id)!).find((x) => x !== c && x.task === c.task && !terminal(x) && !terminal(c));
      if (twin) v.push(`${c.id}: task ${c.task} is also delegated to live ${twin.id}`);
      const blocker = seen.get(c.task);
      if (blocker) v.push(`${c.id}: task ${c.task} delegated again after ${blocker} ended non-retryable`);
      const d = c.failures?.at(-1)?.disposition;
      if (d && NON_RETRYABLE_DISPOSITIONS.includes(d)) seen.set(c.task, c.id);
    }
  }

  // 10. Child results (gate 3): provenance names the reporting child, its
  //     role, task and parent, is never marked verified, and only results the
  //     recipient verified with sufficient M9 evidence are promoted.
  for (const [id, r] of sim.results) {
    const p = r.provenance;
    if (r.record.id !== id) v.push(`result ${id}: record id ${r.record.id}`);
    if (p.verified !== false) v.push(`result ${id}: provenance claims verified`);
    if (p.source !== 'agent' || p.actor !== p.childId || p.ref !== p.task) v.push(`result ${id}: provenance fields disagree`);
    const child = sim.agents.get(p.childId);
    if (!child) v.push(`result ${id}: unknown child ${p.childId}`);
    else {
      if (child.parentId !== p.recipient) v.push(`result ${id}: recipient ${p.recipient} is not the parent of ${child.id}`);
      if (child.roleId !== p.roleId) v.push(`result ${id}: role ${p.roleId} is not ${child.roleId}`);
      if ((child.task ?? child.id) !== p.task) v.push(`result ${id}: task ${p.task} is not ${child.task ?? child.id}`);
      if (sim.rootOf(child.id)?.id !== r.record.projectId) v.push(`result ${id}: stored outside its tree`);
    }
    const mp = r.record.provenance;
    if (mp.source !== p.source || mp.actor !== p.actor || mp.ref !== p.ref || mp.capturedAt !== p.capturedAt) v.push(`result ${id}: memory provenance differs`);
    if (p.capturedAt > sim.now) v.push(`result ${id}: captured in the future`);
    if (r.record.status === 'verified' && insufficientEvidence(r.record.kind, currentEvidence(r.record))) v.push(`result ${id}: verified without sufficient evidence`);
    if (r.record.evidence.some((e) => e.observedAt < p.capturedAt)) v.push(`result ${id}: evidence observed before the result existed`);
    if (r.promotedAt !== undefined && (r.record.status !== 'verified' || r.record.verifiedAt === undefined || r.promotedAt < r.record.verifiedAt)) v.push(`result ${id}: promoted without verification`);
  }
  return v;
}
