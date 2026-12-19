import { AgentError } from '../shared/types/results';
import type { ResearchRepository } from './ResearchRepository';
import type { SessionRegistry } from './SessionRegistry';
import { isManualVerdict, MAX_EVIDENCE_CHARS, sourceClaims, type SourceCheckVerdict } from './sourceCheck';
import { aggregateFingerprint, deriveEvidence, groupSources, MAX_VERIFICATION_NOTE, sourceResponses, sourceState, type ProjectSource, type SourceUrlPolicy } from './sources';
import type { ResearchProject, ResearchProjectDetail, ResearchProjectInput, ResearchProjectStatus, SourceRejection, SourceVerificationState } from './types';
import { checkRoundDeadline } from './limits';
import { checkBudget } from './usage';

export const MAX_RESEARCHERS = 8;
export const MAX_ROUNDS = 10;
export const DEFAULT_ROUNDS = 3;
const MAX_TITLE = 120;
const MAX_QUESTION = 20_000;

const invalid = (m: string) => new AgentError('INVALID_ACTION', m);
/** Only finished projects are archived: nothing drives them, so the orchestrator does not write them. */
const ARCHIVABLE: readonly ResearchProjectStatus[] = ['completed', 'stopped', 'failed'];
const MAX_QUERY = 200;
const VERDICTS: readonly SourceVerificationState[] = ['unverified', 'verified', 'disputed'];

export interface ProjectSearch {
  query?: string;
  includeArchived?: boolean;
  limit?: number;
}

export interface ProjectSources {
  sources: ProjectSource[];
  /** Links refused by the source URL policy across the project's answers, by reason. */
  rejected: Partial<Record<SourceRejection, number>>;
}

/** A source as an automatic check sees it (#7): its quotes, and whether the user already decided. */
export interface SourceCheckCandidate {
  evidenceId: string;
  canonicalUrl: string;
  /** What the citing answers quote next to the link. */
  claims: string[];
  /** The user's own verdict stands: the check skips this source. */
  manual: boolean;
}

/**
 * Creates, lists and deletes research projects. Running them is the
 * orchestrator's job (phase 6.4); a project is created as a draft.
 */
export class ResearchProjects {
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly sourcePolicy: SourceUrlPolicy;
  private readonly sourceMaxAgeMs: number | undefined;
  private readonly sourceLocks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly repo: ResearchRepository,
    private readonly sessions: SessionRegistry,
    opts: { now?: () => number; newId?: () => string; sourcePolicy?: SourceUrlPolicy; sourceMaxAgeMs?: number } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.newId = opts.newId ?? (() => crypto.randomUUID());
    this.sourcePolicy = opts.sourcePolicy ?? {};
    this.sourceMaxAgeMs = opts.sourceMaxAgeMs;
  }

  async create(input: ResearchProjectInput): Promise<ResearchProject> {
    const title = (input.title ?? '').trim().replace(/\s+/g, ' ');
    const question = (input.question ?? '').trim();
    if (!title || title.length > MAX_TITLE) throw invalid(`Give the project a title (up to ${MAX_TITLE} characters).`);
    if (!question) throw invalid('Enter the research question.');
    if (question.length > MAX_QUESTION) throw invalid(`The research question is limited to ${MAX_QUESTION} characters.`);
    const maxRounds = input.maxRounds ?? DEFAULT_ROUNDS;
    if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > MAX_ROUNDS) throw invalid(`Rounds must be between 1 and ${MAX_ROUNDS}.`);

    const budget = checkBudget(input.budget);
    if ('error' in budget) throw invalid(budget.error);
    const deadline = checkRoundDeadline(input.roundDeadlineMs);
    if ('error' in deadline) throw invalid(deadline.error);
    const ids = [...new Set(input.researcherIds ?? [])];
    if (!ids.length) throw invalid('Choose at least one researcher.');
    if (ids.length > MAX_RESEARCHERS) throw invalid(`At most ${MAX_RESEARCHERS} researchers per project.`);
    if (ids.includes(input.coordinatorId)) throw invalid('The coordinator cannot also be a researcher.');
    const required = [...new Set(input.requiredResearcherIds ?? [])];
    if (required.some((id) => !ids.includes(id))) throw invalid('A required researcher must be one of the project\'s researchers.');

    const coordinator = await this.sessions.record(input.coordinatorId);
    if (coordinator.role !== 'coordinator' || !coordinator.enabled) throw new AgentError('INVALID_STATE', `"${coordinator.name}" is not the enabled coordinator.`);
    const sessionNames: Record<string, string> = { [coordinator.id]: coordinator.name };
    for (const id of ids) {
      const s = await this.sessions.record(id);
      if (s.role !== 'researcher' || !s.enabled) throw new AgentError('INVALID_STATE', `"${s.name}" is not an enabled researcher.`);
      sessionNames[s.id] = s.name;
    }

    const t = this.now();
    const project: ResearchProject = {
      id: this.newId(),
      title,
      question,
      coordinatorId: coordinator.id,
      researcherIds: ids,
      ...(required.length && { requiredResearcherIds: required }),
      sessionNames,
      maxRounds,
      autoDispatch: input.autoDispatch === true,
      budget: budget.budget,
      ...(deadline.value !== undefined && { roundDeadlineMs: deadline.value }),
      status: 'draft',
      createdAt: t,
      updatedAt: t,
    };
    await this.repo.putProject(project);
    return project;
  }

  list(limit?: number): Promise<ResearchProject[]> {
    return this.repo.listProjects(limit);
  }

  async detail(id: string): Promise<ResearchProjectDetail> {
    const d = await this.repo.detail(id);
    if (!d) throw new AgentError('NOT_FOUND', 'Research project not found.');
    return d;
  }

  /**
   * Projects whose title, question or session names contain every word of
   * the query (case-insensitive), newest first. Archived projects only when asked.
   */
  async search(q: ProjectSearch = {}): Promise<ResearchProject[]> {
    const query = (q.query ?? '').trim().toLowerCase();
    if (query.length > MAX_QUERY) throw invalid(`Search is limited to ${MAX_QUERY} characters.`);
    const words = query.split(/\s+/).filter(Boolean);
    const limit = q.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw invalid('The result limit must be between 1 and 500.');
    const all = await this.repo.listProjects(Number.MAX_SAFE_INTEGER);
    return all
      .filter((p) => q.includeArchived === true || !p.archivedAt)
      .filter((p) => {
        if (!words.length) return true;
        const hay = [p.title, p.question, ...Object.values(p.sessionNames)].join('\n').toLowerCase();
        return words.every((w) => hay.includes(w));
      })
      .slice(0, limit);
  }

  /** Hides a finished project from the default list. Its runs, answers, sources and reports are kept. */
  archive(id: string): Promise<ResearchProject> {
    return this.setArchived(id, true);
  }

  unarchive(id: string): Promise<ResearchProject> {
    return this.setArchived(id, false);
  }

  private async setArchived(id: string, archived: boolean): Promise<ResearchProject> {
    const p = await this.repo.getProject(id);
    if (!p) throw new AgentError('NOT_FOUND', 'Research project not found.');
    if (archived) {
      if (!ARCHIVABLE.includes(p.status)) throw new AgentError('INVALID_STATE', 'Only a completed, stopped or failed project can be archived.');
      if (p.archivedAt) return p;
      p.archivedAt = this.now();
    } else {
      if (!p.archivedAt) return p;
      delete p.archivedAt;
    }
    p.updatedAt = this.now();
    await this.repo.putProject(p);
    return p;
  }

  /**
   * The project's sources with their provenance. Answers received since the
   * last call get their evidence recorded first (once; answers are otherwise
   * never rewritten).
   */
  sources(projectId: string): Promise<ProjectSources> {
    return this.withSources(projectId, async () => this.readSources(await this.syncSources(projectId)));
  }

  /** Records the user's verdict on a source, against the evidence as it stands now. */
  async verifySource(projectId: string, evidenceId: string, verdict: { state: SourceVerificationState; note?: string }): Promise<ProjectSources> {
    if (!VERDICTS.includes(verdict.state)) throw invalid('Unknown verification state.');
    const note = (verdict.note ?? '').trim();
    if (note.length > MAX_VERIFICATION_NOTE) throw invalid(`The note is limited to ${MAX_VERIFICATION_NOTE} characters.`);
    return this.withSources(projectId, async () => {
      const detail = await this.syncSources(projectId);
      const holders = sourceResponses(detail).filter((r) => r.sources?.some((e) => e.evidenceId === evidenceId));
      if (!holders.length) throw new AgentError('NOT_FOUND', 'Source not found in this project.');
      const fingerprint = await aggregateFingerprint(holders.flatMap((r) => r.sources!.filter((e) => e.evidenceId === evidenceId).map((e) => e.fingerprint)));
      const at = this.now();
      for (const r of holders) {
        for (const e of r.sources!) {
          if (e.evidenceId !== evidenceId) continue;
          e.verification = verdict.state === 'unverified' ? { state: 'unverified' } : { state: verdict.state, at, fingerprint, ...(note && { note }) };
        }
        await this.repo.putResponse(r);
      }
      return this.readSources(detail);
    });
  }

  /** The URL policy sources are recorded under; automatic checks apply the same one. */
  get urlPolicy(): SourceUrlPolicy {
    return this.sourcePolicy;
  }

  /** The project's sources with the quotes an automatic check compares against the page. */
  sourceCheckCandidates(projectId: string): Promise<SourceCheckCandidate[]> {
    return this.withSources(projectId, async () => {
      const detail = await this.syncSources(projectId);
      const responses = sourceResponses(detail);
      return (await this.readSources(detail)).sources.map((s) => {
        const claims: string[] = [];
        for (const r of responses) {
          if (!r.sources?.some((e) => e.evidenceId === s.evidenceId)) continue;
          for (const c of sourceClaims(r.text, s.canonicalUrl, this.sourcePolicy)) if (!claims.includes(c)) claims.push(c);
        }
        return { evidenceId: s.evidenceId, canonicalUrl: s.canonicalUrl, claims, manual: isManualVerdict(s.verification) };
      });
    });
  }

  /**
   * Records an automatic check's verdict on a source, unless the user has
   * given one meanwhile (checked again here, under the same lock as the
   * user's verdicts). Returns false when the user's verdict was kept.
   */
  async recordSourceCheck(projectId: string, evidenceId: string, verdict: SourceCheckVerdict & { state: 'verified' | 'disputed' }, fetchedAt: number): Promise<boolean> {
    return this.withSources(projectId, async () => {
      const detail = await this.syncSources(projectId);
      const holders = sourceResponses(detail).filter((r) => r.sources?.some((e) => e.evidenceId === evidenceId));
      if (!holders.length) throw new AgentError('NOT_FOUND', 'Source not found in this project.');
      const current = (await this.readSources(detail)).sources.find((s) => s.evidenceId === evidenceId);
      if (isManualVerdict(current?.verification)) return false;
      const fingerprint = await aggregateFingerprint(holders.flatMap((r) => r.sources!.filter((e) => e.evidenceId === evidenceId).map((e) => e.fingerprint)));
      const at = this.now();
      const note = verdict.reason.slice(0, MAX_VERIFICATION_NOTE);
      const evidence = verdict.evidence?.slice(0, MAX_EVIDENCE_CHARS + 2);
      for (const r of holders) {
        for (const e of r.sources!) {
          if (e.evidenceId !== evidenceId) continue;
          e.verification = { state: verdict.state, at, fingerprint, note, by: 'auto', fetchedAt, ...(evidence && { evidence }) };
        }
        await this.repo.putResponse(r);
      }
      return true;
    });
  }

  private async withSources<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sourceLocks.get(projectId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    this.sourceLocks.set(projectId, run);
    try {
      return await run;
    } finally {
      if (this.sourceLocks.get(projectId) === run) this.sourceLocks.delete(projectId);
    }
  }

  private async syncSources(projectId: string): Promise<ResearchProjectDetail> {
    const detail = await this.detail(projectId);
    for (const r of sourceResponses(detail)) {
      if (r.sources) continue;
      const { sources, rejected } = await deriveEvidence(projectId, r, this.sourcePolicy);
      r.sources = sources;
      if (Object.keys(rejected).length) r.rejectedSources = rejected;
      await this.repo.putResponse(r);
    }
    return detail;
  }

  private async readSources(detail: ResearchProjectDetail): Promise<ProjectSources> {
    const opts = { now: this.now(), ...(this.sourceMaxAgeMs !== undefined && { maxAgeMs: this.sourceMaxAgeMs }) };
    const responses = sourceResponses(detail);
    const sources: ProjectSource[] = [];
    for (const g of groupSources(detail, opts)) {
      const evidence = responses.flatMap((r) => (r.sources ?? []).filter((e) => e.evidenceId === g.evidenceId));
      const fingerprint = await aggregateFingerprint(evidence.map((e) => e.fingerprint));
      const s = sourceState(evidence, { ...opts, fingerprint });
      const source: ProjectSource = { ...g, fingerprint, state: s.state };
      delete source.staleReason;
      delete source.verification;
      if (s.staleReason) source.staleReason = s.staleReason;
      if (s.verification) source.verification = s.verification;
      sources.push(source);
    }
    const rejected: Partial<Record<SourceRejection, number>> = {};
    for (const r of responses) for (const [k, n] of Object.entries(r.rejectedSources ?? {}) as [SourceRejection, number][]) rejected[k] = (rejected[k] ?? 0) + n;
    return { sources, rejected };
  }

  async remove(id: string): Promise<true> {
    const p = await this.repo.getProject(id);
    if (!p) throw new AgentError('NOT_FOUND', 'Research project not found.');
    if (p.status === 'running' || p.status === 'awaiting_user') throw new AgentError('INVALID_STATE', 'Stop the project before deleting it.');
    await this.repo.deleteProject(id);
    return true;
  }
}
