import { AgentError } from '../shared/types/results';
import type { ResearchRepository } from './ResearchRepository';
import type { SessionRegistry } from './SessionRegistry';
import type { ResearchProject, ResearchProjectDetail, ResearchProjectInput } from './types';
import { checkRoundDeadline } from './limits';
import { checkBudget } from './usage';

export const MAX_RESEARCHERS = 8;
export const MAX_ROUNDS = 10;
export const DEFAULT_ROUNDS = 3;
const MAX_TITLE = 120;
const MAX_QUESTION = 20_000;

const invalid = (m: string) => new AgentError('INVALID_ACTION', m);

/**
 * Creates, lists and deletes research projects. Running them is the
 * orchestrator's job (phase 6.4); a project is created as a draft.
 */
export class ResearchProjects {
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(
    private readonly repo: ResearchRepository,
    private readonly sessions: SessionRegistry,
    opts: { now?: () => number; newId?: () => string } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.newId = opts.newId ?? (() => crypto.randomUUID());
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

  async remove(id: string): Promise<true> {
    const p = await this.repo.getProject(id);
    if (!p) throw new AgentError('NOT_FOUND', 'Research project not found.');
    if (p.status === 'running' || p.status === 'awaiting_user') throw new AgentError('INVALID_STATE', 'Stop the project before deleting it.');
    await this.repo.deleteProject(id);
    return true;
  }
}
