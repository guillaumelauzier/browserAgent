/**
 * Posts a finding to the owner's GitHub repository (#356).
 *
 *   check ─▶ preview ─▶ owner approves ─▶ publish ─▶ posted
 *                                            └─▶ uncertain ─▶ reconcile ─▶ posted, or proven absent
 *
 * An approval belongs to one exact preview, works once and expires. Before the
 * post everything is read again; any difference refuses it. The intent is on
 * disk before the request leaves, and the request is sent once. While its
 * outcome is unknown, also after a worker restart, nothing else is posted for
 * the finding.
 */
import { GitHubClient, GitHubError, issueUrl, type Account, type Comment, type GitHubClientOptions, type Issue, type Repository } from '../../integrations/github/GitHubClient';
import type { GitHubTokenStore } from '../../integrations/github/GitHubTokenStore';
import { sha256Hex } from '../../research/orchestration/promptLibrary';
import type { AuditLog } from '../../security/audit/AuditLog';
import { AgentError, type ErrorCode } from '../../shared/types/results';
import type { QaReportStore } from '../store/QaReportStore';
import { retestedBuild, type HistoryEntry } from '../retest/history';
import { draftComment, draftIssue, draftRetest, issueSource, isPublishable, textDigest, type IssueSource } from './draft';
import type { IssueLink, IssueRecord, IssueStore, PostIntent } from './IssueStore';
import { findMatches, offers, type Matches, type Offer, type PostAction } from './matching';
import type { ProjectRepositories, ProjectRepository } from './projectRepository';

export const APPROVAL_MS = 10 * 60_000;
/** A post that is missing counts as not carried out only this long after it was sent, */
export const ABSENT_AFTER_MS = 5 * 60_000;
/** and when two checks this far apart did not find it. */
export const ABSENT_GAP_MS = 60_000;

export interface PreviewInput {
  runId: string;
  fingerprint: string;
  action: PostAction;
  issue?: number;
  /** References of the text evidence the owner ticked. */
  evidence: readonly string[];
  /** Hints the owner looked at and ruled out. */
  notSame: readonly number[];
  /** A comment on the linked issue with this retest result instead of a new sighting (#357). */
  retest?: string;
}

export interface PostLink extends IssueLink {
  url: string;
}
export interface Hold {
  action: PostAction;
  repository: string;
  at: number;
  /** The request is still under way in this worker. */
  sending: boolean;
}
/** What is known without asking GitHub. */
export interface IssueState {
  hasToken: boolean;
  projectKey: string;
  target?: ProjectRepository;
  publishable: boolean;
  link?: PostLink;
  hold?: Hold;
  /** The last retest result, if it can be posted to the linked issue. */
  retest?: { id: string; outcome: HistoryEntry['outcome'] };
}
export interface IssueCheck extends Matches {
  repository: Repository;
  account: string;
}
export interface IssuePreview {
  id: string;
  digest: string;
  expiresAt: number;
  action: PostAction;
  issue?: { number: number; title: string; state: 'open' | 'closed' };
  repository: Repository;
  account: string;
  /** Missing for a comment. */
  title?: string;
  body: string;
  labels: string[];
  /** Configured, but the repository does not have them. */
  missingLabels: string[];
}
export type PublishResult =
  /** `differs`: what GitHub shows differently from the preview. */
  | { status: 'posted'; link: PostLink; differs: string[] }
  | { status: 'uncertain'; message: string };
export type ReconcileResult = { status: 'posted'; link: PostLink; differs: string[] } | { status: 'waiting'; message: string } | { status: 'absent' };

export interface IssuePublisherDeps {
  runs: Pick<QaReportStore, 'getRun'>;
  store: IssueStore;
  targets: ProjectRepositories;
  tokens: GitHubTokenStore;
  /** Whether the browser grants access to the API's address. */
  hasAccess: () => Promise<boolean>;
  loadPrivateAddresses: () => Promise<unknown>;
  /** The last retest result of a finding, unless something newer is known (#357). */
  retests?: { latest(projectKey: string, fingerprint: string): Promise<HistoryEntry | undefined> };
  audit: Pick<AuditLog, 'append'>;
  github?: Omit<GitHubClientOptions, 'now' | 'pause'>;
  now?: () => number;
}

interface Prepared {
  gh: GitHubClient;
  record: IssueRecord;
  projectKey: string;
  target: ProjectRepository;
  account: Account;
  preview: Omit<IssuePreview, 'id' | 'expiresAt'>;
  /** See {@link PostIntent.before}. */
  before: number;
}
interface Approval {
  input: PreviewInput;
  digest: string;
  revision: number;
  expiresAt: number;
}

const CODES: Record<GitHubError['kind'], ErrorCode> = {
  auth: 'AUTH_REQUIRED',
  forbidden: 'PERMISSION_REQUIRED',
  'not-found': 'NOT_FOUND',
  gone: 'NOT_FOUND',
  moved: 'INVALID_STATE',
  rejected: 'DATA_SOURCE_ERROR',
  'rate-limited': 'DATA_SOURCE_ERROR',
  unavailable: 'DATA_SOURCE_ERROR',
};
const refuse = (code: ErrorCode, message: string): never => {
  throw new AgentError(code, message, false);
};
const toLink = (l: IssueLink): PostLink => ({ ...l, url: issueUrl(l.repository, l.number) });
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export class IssuePublisher {
  /** Previews the owner may approve, in memory only: a restarted worker needs a new one. */
  private readonly approvals = new Map<string, Approval>();
  /** Posts this worker is waiting for. */
  private readonly sending = new Set<string>();

  constructor(private readonly d: IssuePublisherDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private async source(runId: string, fingerprint: string): Promise<IssueSource> {
    await this.d.loadPrivateAddresses();
    const { run, annotations } = await this.d.runs.getRun(runId);
    return issueSource(run, annotations, fingerprint) ?? refuse('NOT_FOUND', 'This run does not have the finding any more.');
  }

  /** One client, so the account that was checked is the account that posts. */
  private async connect(): Promise<GitHubClient> {
    if (!(await this.d.hasAccess())) refuse('PERMISSION_REQUIRED', 'Allow access to GitHub first.');
    const token = (await this.d.tokens.get()) ?? refuse('AUTH_REQUIRED', 'Save a GitHub token first.');
    return new GitHubClient(token, { ...this.d.github, now: () => this.now(), pause: this.d.tokens });
  }

  private async facing<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (e) {
      throw e instanceof GitHubError ? new AgentError(CODES[e.kind], e.message, false) : e;
    }
  }

  private async open(projectKey: string): Promise<{ gh: GitHubClient; target: ProjectRepository; repo: Repository; account: Account }> {
    const target = (await this.d.targets.get(projectKey)) ?? refuse('INVALID_STATE', 'Enter the repository of this project first.');
    const gh = await this.connect();
    const repo = await gh.repository(target.repository);
    if (!sameName(repo.fullName, target.repository) || (target.repositoryId !== undefined && target.repositoryId !== repo.id)) refuse('INVALID_STATE', 'This is not the repository that was checked before. It was renamed, transferred or replaced. Enter it again.');
    if (repo.archived || !repo.hasIssues) refuse('INVALID_STATE', repo.archived ? 'The repository is archived.' : 'Issues are turned off in the repository.');
    const account = await gh.account();
    if (target.repositoryId === undefined) await this.d.targets.rememberId(projectKey, target.repository, repo.id);
    return { gh, target, repo, account };
  }

  private async matches(gh: GitHubClient, repo: Repository, account: Account, { view }: IssueSource, { link }: IssueRecord): Promise<Matches> {
    if (link && link.repositoryId !== repo.id) return { problem: `The finding is linked to an issue in another repository, ${link.repository}. Remove the link to go on.`, confirmed: [], hints: [], similar: [], newest: 0 };
    return findMatches(gh, repo, account, { fingerprint: view.fingerprint, title: view.title, component: view.component, ...(link && { linked: link.number }) }, this.now());
  }

  /** Refuses when a post for the finding is still open. */
  private async free(fingerprint: string): Promise<IssueRecord> {
    const record = await this.d.store.get(fingerprint);
    if (record.intent) refuse('INVALID_STATE', 'It is not known yet whether the last post for this finding arrived. Check that first.');
    return record;
  }

  async state(runId: string, fingerprint: string): Promise<IssueState> {
    const { projectKey, view } = await this.source(runId, fingerprint);
    const [token, target, { link, intent }, last] = await Promise.all([this.d.tokens.get(), this.d.targets.get(projectKey), this.d.store.get(fingerprint), this.d.retests?.latest(projectKey, fingerprint)]);
    return {
      hasToken: !!token,
      projectKey,
      ...(target && { target }),
      publishable: isPublishable(view),
      ...(link && { link: toLink(link) }),
      ...(intent && { hold: { action: intent.action, repository: intent.repository, at: intent.at, sending: this.sending.has(fingerprint) } }),
      ...(link && last && retestedBuild(last) && { retest: { id: last.id, outcome: last.outcome } }),
    };
  }

  /** The issue as text to copy. Needs no token and sends nothing. */
  async markdown(runId: string, fingerprint: string, evidence: readonly string[]): Promise<string> {
    const { title, body } = draftIssue(await this.source(runId, fingerprint), evidence);
    return `# ${title}\n\n${body}\n`;
  }

  async check(runId: string, fingerprint: string): Promise<IssueCheck> {
    return this.facing(async () => {
      const source = await this.source(runId, fingerprint);
      const record = await this.d.store.get(fingerprint);
      const { gh, repo, account } = await this.open(source.projectKey);
      return { ...(await this.matches(gh, repo, account, source, record)), repository: repo, account: account.login };
    });
  }

  private async retestText(source: IssueSource, { retest, issue, evidence, fingerprint }: PreviewInput, { link }: IssueRecord): Promise<string> {
    if (link?.number !== issue) refuse('INVALID_STATE', 'A retest result can only be posted to the linked issue.');
    if (evidence.length) refuse('INVALID_ACTION', 'Evidence of the finding is not sent with a retest result.');
    const last = await this.d.retests?.latest(source.projectKey, fingerprint);
    if (!last || last.id !== retest) return refuse('INVALID_STATE', 'This is not the last result for the finding any more. Look at it again.');
    return draftRetest(source, last);
  }

  /** Reads everything and builds the exact post, or refuses. */
  private async prepare(input: PreviewInput): Promise<Prepared> {
    const { action, issue: number, evidence, notSame, fingerprint } = input;
    const source = await this.source(input.runId, fingerprint);
    if (!isPublishable(source.view)) refuse('INVALID_ACTION', 'Only confirmed and intermittent findings can be posted. This one can be copied as text.');
    if (input.retest !== undefined && action !== 'comment') refuse('INVALID_ACTION', 'A retest result can only be a comment.');
    const record = await this.free(fingerprint);
    const { gh, target, repo, account } = await this.open(source.projectKey);
    const matches = await this.matches(gh, repo, account, source, record);
    if (matches.problem !== undefined) refuse('INVALID_STATE', `Nothing can be posted, because a duplicate cannot be ruled out. ${matches.problem}`);
    // A result may also go to the linked issue when it is closed and another one is open.
    const linked = input.retest !== undefined && action === 'comment' && matches.confirmed.some((m) => m.kind === 'saved' && m.number === number);
    const offer: Offer = linked ? { action, issue: number } : offers(matches, notSame).find((o) => o.action === action && o.issue === number) ?? refuse('INVALID_STATE', 'The issues in the repository have changed, so this is not possible now. Search again.');
    const issue = matches.confirmed.find((m) => m.number === offer.issue);

    let title: string | undefined;
    let body: string;
    let labels: string[] = [];
    let missingLabels: string[] = [];
    let before = matches.newest;
    if (action === 'comment') {
      body = input.retest === undefined ? draftComment(source, evidence, issue!.state === 'closed') : await this.retestText(source, input, record);
      const comments = await gh.comments(repo.fullName, issue!.number);
      if (!comments.complete) refuse('INVALID_STATE', 'The issue has too many comments to rule out a duplicate.');
      const own = await textDigest(body);
      for (const c of comments.items) if (c.authorId === account.id && (await textDigest(c.body)) === own) refuse('INVALID_STATE', 'The same comment is already there.');
      before = comments.items.reduce((n, c) => Math.max(n, c.id), 0);
    } else {
      ({ title, body } = draftIssue(source, evidence, action === 'regression' ? issue!.number : undefined));
      if (target.labels.length) {
        const there = new Map((await gh.labels(repo.fullName)).map((l) => [l.toLowerCase(), l]));
        labels = target.labels.flatMap((l) => there.get(l.toLowerCase()) ?? []);
        missingLabels = target.labels.filter((l) => !there.has(l.toLowerCase()));
      }
    }
    const digest = await sha256Hex(JSON.stringify(['qa-issue/1', repo.id, repo.fullName, repo.visibility, account.id, account.login, action, issue?.number ?? null, issue?.state ?? null, title ?? null, body, labels]));
    return {
      gh,
      record,
      projectKey: source.projectKey,
      target,
      account,
      before,
      preview: {
        digest,
        action,
        ...(issue && { issue: { number: issue.number, title: issue.title, state: issue.state } }),
        repository: repo,
        account: account.login,
        ...(title !== undefined && { title }),
        body,
        labels,
        missingLabels,
      },
    };
  }

  /** A new preview replaces the earlier one of the same finding. */
  async preview(input: PreviewInput): Promise<IssuePreview> {
    return this.facing(async () => {
      const { preview, record } = await this.prepare(input);
      this.forget(input.fingerprint);
      const id = crypto.randomUUID();
      const expiresAt = this.now() + APPROVAL_MS;
      this.approvals.set(id, { input, digest: preview.digest, revision: record.revision, expiresAt });
      return { ...preview, id, expiresAt };
    });
  }

  private forget(fingerprint: string): void {
    for (const [id, a] of this.approvals) if (a.input.fingerprint === fingerprint || a.expiresAt <= this.now()) this.approvals.delete(id);
  }

  /** Called only for the owner's approval of the preview with this digest. */
  async publish(previewId: string, digest: string): Promise<PublishResult> {
    // Taken out before anything is awaited: a second click finds nothing.
    const approval = this.approvals.get(previewId);
    this.approvals.delete(previewId);
    if (!approval || approval.digest !== digest || approval.expiresAt <= this.now()) return refuse('APPROVAL_STALE', 'This approval was used or has expired. Make a new preview.');
    const { input } = approval;
    const { fingerprint } = input;
    const again = await this.facing(() => this.prepare(input)).catch(async (e: unknown) => {
      await this.log(input.action, fingerprint, 'blocked', e instanceof AgentError ? e.code : 'INTERNAL');
      throw e;
    });
    const { gh, account, preview, projectKey, target } = again;
    const { repository: repo, title, body, labels } = preview;
    // Reading GitHub took a while; the owner may have entered another repository meanwhile.
    const targetNow = await this.d.targets.get(projectKey);
    if (preview.digest !== digest || again.record.revision !== approval.revision || targetNow?.repository !== target.repository) {
      await this.log(input.action, fingerprint, 'blocked', 'APPROVAL_STALE');
      return refuse('APPROVAL_STALE', 'Something changed since the preview: the text, the repository, its visibility, the account or the issues. Nothing was posted. Make a new preview.');
    }

    const intent: PostIntent = {
      digest,
      action: input.action,
      projectKey,
      repositoryId: repo.id,
      repository: repo.fullName,
      accountId: account.id,
      account: account.login,
      ...(input.action === 'comment' && { issue: input.issue! }),
      textDigest: await textDigest(body, title),
      before: again.before,
      at: this.now(),
    };
    const { link } = again.record;
    this.sending.add(fingerprint);
    try {
      const held = await this.d.store.replace(again.record, { link, intent });
      let post: Issue | Comment;
      try {
        post = title === undefined ? await gh.createComment(repo.fullName, input.issue!, body) : await gh.createIssue(repo.fullName, { title, body, labels });
      } catch (e) {
        if (e instanceof GitHubError && !e.mayHavePosted) {
          await this.d.store.replace(held, { link });
          await this.log(input.action, fingerprint, 'failure', CODES[e.kind]);
          throw new AgentError(CODES[e.kind], `Nothing was posted. ${e.message}`, false);
        }
        await this.log(input.action, fingerprint, 'failure', 'UNCERTAIN');
        return { status: 'uncertain', message: 'It is not known whether the post arrived.' };
      }
      const posted: IssueLink = { repositoryId: repo.id, repository: repo.fullName, number: 'number' in post ? post.number : input.issue!, at: this.now() };
      await this.d.store.replace(held, { link: posted });
      await this.log(input.action, fingerprint, 'success');
      return { status: 'posted', link: toLink(posted), differs: await this.readBack(gh, post, posted, preview, intent) };
    } finally {
      this.sending.delete(fingerprint);
    }
  }

  /** Names the parts that GitHub shows differently from what was approved. */
  private async readBack(gh: GitHubClient, post: Issue | Comment, link: IssueLink, preview: Prepared['preview'], intent: PostIntent): Promise<string[]> {
    const url = issueUrl(link.repository, link.number);
    try {
      if (!('number' in post)) {
        const c = await gh.comment(link.repository, post.id);
        return [c.authorId !== intent.accountId && 'account', !sameName(c.url.split('#')[0]!, url) && 'address', (await textDigest(c.body)) !== intent.textDigest && 'text'].filter((x) => x !== false);
      }
      const i = await gh.issue(link.repository, link.number);
      const names = (xs: readonly string[]) => JSON.stringify([...xs].sort());
      return [
        i.authorId !== intent.accountId && 'account',
        !sameName(i.url, url) && 'address',
        i.title.trim() !== preview.title?.trim() && 'title',
        (await textDigest(i.body)) !== (await textDigest(preview.body)) && 'text',
        names(i.labels) !== names(preview.labels) && 'labels',
      ].filter((x) => x !== false);
    } catch (e) {
      if (e instanceof GitHubError) return ['not read back'];
      throw e;
    }
  }

  /** Finds out by reading what became of a post. Sends nothing. */
  async reconcile(fingerprint: string): Promise<ReconcileResult> {
    return this.facing(async () => {
      const record = await this.d.store.get(fingerprint);
      const { intent, link } = record;
      if (!intent) return refuse('INVALID_STATE', 'There is no open post for this finding.');
      if (this.sending.has(fingerprint)) return refuse('INVALID_STATE', 'The post is still being sent.');
      const gh = await this.connect();
      const repository = await this.postedTo(gh, intent);
      const account = await gh.account();

      const wrote = (x: { authorId: number; body: string }) => x.authorId === intent.accountId && x.body.includes(fingerprint);
      const found: { number: number; text: string }[] = [];
      /** Issue numbers or comment IDs; search and list can both find one. */
      const seen = new Set<number>();
      let complete: boolean;
      if (intent.issue !== undefined) {
        const comments = await gh.comments(repository, intent.issue);
        complete = comments.complete;
        for (const c of comments.items) {
          if (c.id <= intent.before || !wrote(c)) continue;
          seen.add(c.id);
          found.push({ number: intent.issue, text: await textDigest(c.body) });
        }
      } else {
        // Newest first, so nothing after an issue that was there before can be ours.
        const newer = await gh.newestIssues(repository, (i) => i.number <= intent.before);
        const searched = await gh.search(repository, `"${fingerprint}"`);
        complete = newer.complete && searched.complete;
        for (const i of [...newer.items, ...searched.items]) {
          if (i.number <= intent.before || i.isPullRequest || !wrote(i)) continue;
          seen.add(i.number);
          found.push({ number: i.number, text: await textDigest(i.body, i.title) });
        }
      }
      const exact = found.find((f) => f.text === intent.textDigest);
      const post = exact ?? found[0];
      if (post) {
        const posted: IssueLink = { repositoryId: intent.repositoryId, repository, number: post.number, at: this.now() };
        await this.d.store.replace(record, { link: posted });
        await this.log(intent.action, fingerprint, 'success');
        return { status: 'posted', link: toLink(posted), differs: [...(exact ? [] : ['text']), ...(seen.size > 1 ? ['there is more than one'] : [])] };
      }
      // Another account may not see what this one posted.
      if (account.id !== intent.accountId) return refuse('INVALID_STATE', `The post was made as ${intent.account}. Only a token of that account can show that it is missing.`);
      if (!complete) return refuse('INVALID_STATE', 'GitHub did not return all results, so it is still not known whether the post arrived.');

      const now = this.now();
      const missingSince = intent.missingSince ?? now;
      const ready = Math.max(intent.at + ABSENT_AFTER_MS, missingSince + ABSENT_GAP_MS);
      if (now < ready) {
        if (intent.missingSince === undefined) await this.d.store.replace(record, { link, intent: { ...intent, missingSince } });
        return { status: 'waiting', message: `The post is not there. GitHub can be late, so check once more after ${new Date(Math.ceil(ready / 60_000) * 60_000).toISOString().slice(11, 16)} UTC.` };
      }
      await this.d.store.replace(record, { link });
      this.forget(fingerprint);
      await this.log(intent.action, fingerprint, 'failure', 'NOT_POSTED');
      return { status: 'absent' };
    });
  }

  /** The present name of the repository a post went to. It is recognised by its ID. */
  private async postedTo(gh: GitHubClient, intent: PostIntent): Promise<string> {
    const target = await this.d.targets.get(intent.projectKey);
    for (const name of new Set([intent.repository, ...(target ? [target.repository] : [])])) {
      const repo = await gh.repository(name).catch((e: unknown) => {
        if (e instanceof GitHubError && (e.kind === 'moved' || e.kind === 'not-found')) return undefined;
        throw e;
      });
      if (repo?.id === intent.repositoryId) return repo.fullName;
    }
    return refuse('INVALID_STATE', `The repository ${intent.repository} cannot be found any more. If it was renamed, enter its new name.`);
  }

  /** Links an existing issue. Changes nothing on GitHub. */
  async link(runId: string, fingerprint: string, number: number): Promise<PostLink> {
    return this.facing(async () => {
      if (!Number.isSafeInteger(number) || number <= 0) refuse('INVALID_ACTION', 'The issue number is not valid.');
      const { projectKey } = await this.source(runId, fingerprint);
      const record = await this.free(fingerprint);
      const { gh, repo } = await this.open(projectKey);
      if ((await gh.issue(repo.fullName, number)).isPullRequest) refuse('INVALID_ACTION', 'This is a pull request, not an issue.');
      const link: IssueLink = { repositoryId: repo.id, repository: repo.fullName, number, at: this.now() };
      await this.d.store.replace(record, { link });
      return toLink(link);
    });
  }

  async unlink(fingerprint: string): Promise<void> {
    await this.d.store.replace(await this.free(fingerprint), {});
  }

  /** What was tried and how it ended. No text, repository or account. */
  private async log(action: PostAction, fingerprint: string, outcome: 'success' | 'failure' | 'blocked', errorCode?: string): Promise<void> {
    await this.d.audit
      .append({ timestamp: this.now(), executionId: `qa_issue_${fingerprint}`, initiator: 'user', actionType: 'publish', action: { type: 'publish', target: 'github', step: action }, origin: 'https://api.github.com', risk: 'sensitive', outcome, ...(errorCode && { errorCode }) })
      // A full disk must not hide the outcome from the owner.
      .catch(() => undefined);
  }
}
