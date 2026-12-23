import { decideApproval, keyId, type Baseline, type BaselineRepository, type StoredShot } from '../../../../src/qa/visual/baselines';

/** In-memory stand-in for the baseline database. It applies the same approval decision. */
export class MemoryBaselines implements BaselineRepository {
  readonly baselines = new Map<string, Baseline>();
  readonly candidates = new Map<string, StoredShot>();
  readonly calls: string[] = [];

  async load(key: Parameters<BaselineRepository['load']>[0]) { this.calls.push('load'); return this.baselines.get(keyId(key)); }
  async keys() { return [...this.baselines.values()].map((b) => b.key); }
  async saveCandidate(shot: StoredShot) { this.calls.push('saveCandidate'); this.candidates.set(`${shot.id}|${shot.digest}`, shot); }
  async approve(a: Parameters<BaselineRepository['approve']>[0], now: number) {
    this.calls.push('approve');
    const id = keyId(a.key);
    const d = decideApproval(a, this.baselines.get(id), this.candidates.get(`${id}|${a.newDigest}`), now);
    if (!d.ok) return d;
    this.baselines.set(id, d.baseline);
    this.candidates.delete(`${id}|${a.newDigest}`);
    return { ...d, evicted: [] };
  }
  async prune() { return []; }
  async clear() { this.baselines.clear(); this.candidates.clear(); }
}
