/**
 * Which repository a project's findings may go to (#356).
 *
 * This file is the adapter boundary: project profiles (#344) will own the
 * `repository` field and `authorizeDestination`. Until they land, the owner
 * enters the repository here, per project key. When they do, implement
 * {@link ProjectRepositories} with them; nothing else reads or writes the
 * mapping. It never comes from a finding, a report file, a page or a model.
 */
import { AgentError } from '../../shared/types/results';
import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import { isProjectKey } from '../findings/contract';

export interface ProjectRepository {
  /** `owner/name`, as the owner typed it. */
  readonly repository: string;
  /** GitHub's ID, remembered at the first check. A name can be given to another repository later. */
  readonly repositoryId?: number;
  /** Labels for new issues, where the repository has them. */
  readonly labels: readonly string[];
}

export interface ProjectRepositories {
  get(projectKey: string): Promise<ProjectRepository | undefined>;
  /** An empty repository removes the entry. */
  set(projectKey: string, repository: string, labels: readonly string[]): Promise<void>;
  /** Does nothing when the entry has changed or has an ID already. */
  rememberId(projectKey: string, repository: string, id: number): Promise<void>;
}

const KEY = 'qa.projectRepositories';
/** The rule of #344's project profiles. */
const REPOSITORY_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
export const isRepositoryName = (v: unknown): v is string => typeof v === 'string' && REPOSITORY_RE.test(v) && !/\/\.{1,2}$/.test(v);

const MAX_LABELS = 10;

function checkLabels(labels: readonly string[]): string[] {
  const out = [...new Set((Array.isArray(labels) ? labels : []).map((l) => String(l).trim()).filter(Boolean))];
  if (out.length > MAX_LABELS || out.some((l) => l.length > 50 || /[\p{Cc}\p{Cf},]/u.test(l))) throw new AgentError('INVALID_ACTION', `Enter at most ${MAX_LABELS} labels of up to 50 characters.`, false);
  return out;
}

export class LocalProjectRepositories implements ProjectRepositories {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly area: KeyValueArea) {}

  private async all(): Promise<Record<string, ProjectRepository>> {
    return { ...((await this.area.get(KEY))[KEY] as Record<string, ProjectRepository> | undefined) };
  }

  private change(work: (all: Record<string, ProjectRepository>) => void): Promise<void> {
    const run = this.queue.then(async () => {
      const all = await this.all();
      work(all);
      await this.area.set({ [KEY]: all });
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  async get(projectKey: string): Promise<ProjectRepository | undefined> {
    const found = isProjectKey(projectKey) ? (await this.all())[projectKey] : undefined;
    return found && isRepositoryName(found.repository) ? found : undefined;
  }

  async set(projectKey: string, repository: string, labels: readonly string[]): Promise<void> {
    if (!isProjectKey(projectKey)) throw new AgentError('INVALID_ACTION', 'The project key is not valid.', false);
    const name = typeof repository === 'string' ? repository.trim() : '';
    if (name && !isRepositoryName(name)) throw new AgentError('INVALID_ACTION', 'Enter the repository as owner/name.', false);
    const checked = checkLabels(labels);
    await this.change((all) => {
      // Saving again also accepts a repository that was replaced under the same name.
      if (name) all[projectKey] = { repository: name, labels: checked };
      else delete all[projectKey];
    });
  }

  async rememberId(projectKey: string, repository: string, id: number): Promise<void> {
    await this.change((all) => {
      const entry = all[projectKey];
      if (entry?.repository === repository && entry.repositoryId === undefined) all[projectKey] = { ...entry, repositoryId: id };
    });
  }
}
