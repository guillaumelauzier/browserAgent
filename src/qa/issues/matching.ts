/**
 * Looks for issues that already describe a finding (#356). GitHub's search
 * index lags behind, so the newest issues are listed as well. Anything that
 * could not be read completely means a duplicate cannot be ruled out.
 *
 * Everything read here was written by others: it is compared and shown, and
 * decides nothing else.
 */
import { GitHubError, issueUrl, type Account, type GitHubClient, type Issue, type Repository } from '../../integrations/github/GitHubClient';

/**
 * `saved`: linked by the owner or made by a post from here. `own`: the
 * signed-in account wrote it and it has the finding's ID. `hint`: the ID is
 * there, but somebody else wrote it or it is only in a comment. `similar`:
 * like words only.
 */
export type MatchKind = 'saved' | 'own' | 'hint' | 'similar';
export interface IssueMatch {
  number: number;
  /** Untrusted. */
  title: string;
  /** Untrusted. */
  author: string;
  state: 'open' | 'closed';
  url: string;
  kind: MatchKind;
}
export interface Matches {
  /** Why a duplicate cannot be ruled out; missing when the check is complete. */
  problem?: string;
  /** Same finding. */
  confirmed: IssueMatch[];
  /** The owner has to look at these. */
  hints: IssueMatch[];
  /** At most {@link MAX_SIMILAR}. */
  similar: IssueMatch[];
  /** Highest number in the repository, pull requests included. A later post gets a higher one. */
  newest: number;
}

export type PostAction = 'create' | 'comment' | 'regression';
export interface Offer {
  action: PostAction;
  /** The issue commented on, or the closed one a regression refers to. */
  issue?: number;
}

/** Longer than search needs to catch up. */
const RECENT_MS = 2 * 86_400_000;
const MAX_SIMILAR = 5;

const wordsOf = (text: string): string[] => [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])];
function alike(a: string, b: string): boolean {
  const [x, y] = [wordsOf(a), wordsOf(b)];
  const shared = x.filter((w) => y.includes(w)).length;
  return shared >= 2 && shared / Math.min(x.length, y.length) >= 0.6;
}

export interface Wanted {
  fingerprint: string;
  title: string;
  component: string;
  /** Number of the linked issue in this repository. */
  linked?: number;
}

export async function findMatches(gh: GitHubClient, repo: Repository, account: Account, want: Wanted, now: number): Promise<Matches> {
  const out: Matches = { confirmed: [], hints: [], similar: [], newest: 0 };
  const seen = new Set<number>();
  const add = (i: Issue, kind: MatchKind, to: IssueMatch[]) => {
    if (seen.has(i.number) || i.isPullRequest) return;
    seen.add(i.number);
    to.push({ number: i.number, title: i.title, author: i.author, state: i.state, url: issueUrl(repo.fullName, i.number), kind });
  };
  const names = (i: Issue) => `${i.title}\n${i.body}`.includes(want.fingerprint);
  const judge = (i: Issue) => {
    if (names(i) && i.authorId === account.id) add(i, 'own', out.confirmed);
    else add(i, 'hint', out.hints);
  };
  try {
    if (want.linked !== undefined) {
      const linked = await gh.issue(repo.fullName, want.linked).catch((e: unknown) => {
        if (e instanceof GitHubError && ['gone', 'not-found', 'moved'].includes(e.kind)) throw new GitHubError(e.kind, `The linked issue ${want.linked} is not in this repository any more. Remove the link to go on.`);
        throw e;
      });
      add(linked, 'saved', out.confirmed);
    }
    const found = await gh.search(repo.fullName, `"${want.fingerprint}"`);
    found.items.forEach(judge);
    const recent = await gh.newestIssues(repo.fullName, (i) => Date.parse(i.createdAt) < now - RECENT_MS);
    out.newest = recent.items.reduce((n, i) => Math.max(n, i.number), 0);
    recent.items.filter(names).forEach(judge);
    // Plain words only: the component name must not add search syntax.
    const component = (want.component.toLowerCase().match(/[a-z0-9]+/g) ?? []).slice(0, 5).join(' ');
    const alikes = component ? (await gh.search(repo.fullName, component)).items : [];
    for (const i of [...recent.items.filter((r) => alike(r.title, want.title)), ...alikes]) if (out.similar.length < MAX_SIMILAR) add(i, 'similar', out.similar);
    if (!found.complete || !recent.complete) out.problem = 'GitHub did not return all results.';
  } catch (e) {
    if (!(e instanceof GitHubError)) throw e;
    out.problem = e.message;
  }
  return out;
}

/** What may be posted. `notSame` are the hints the owner looked at and ruled out. */
export function offers(m: Matches, notSame: readonly number[]): Offer[] {
  if (m.problem !== undefined) return [];
  const open = m.confirmed.filter((i) => i.state === 'open');
  if (open.length) return open.map((i) => ({ action: 'comment', issue: i.number }));
  const newIssue = m.hints.every((h) => notSame.includes(h.number));
  if (m.confirmed.length) return m.confirmed.flatMap((i): Offer[] => [...(newIssue ? [{ action: 'regression', issue: i.number } as const] : []), { action: 'comment', issue: i.number }]);
  return newIssue ? [{ action: 'create' }] : [];
}
