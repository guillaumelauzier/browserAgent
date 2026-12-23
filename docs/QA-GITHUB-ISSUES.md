# GitHub issues for QA findings

Status: implemented (#356). Tested against a mock of the GitHub API with synthetic findings. Nothing has been posted to the real GitHub yet; a first real post is a step for the owner.

A [finding](QA-FINDINGS.md) of a saved [run](QA-REPORTS.md) becomes a GitHub issue, or a comment on the issue that is already there. The owner sees the exact text first and approves it. Without GitHub access the same text can be copied.

```text
search ─▶ preview ─▶ owner approves ─▶ everything read again ─▶ intent saved ─▶ one POST ─▶ read back
                                              │ any change                          │ no clear answer
                                              ▼                                     ▼
                                      refused, new preview           held ─▶ "Check what happened" ─▶ found, or proven absent
```

| File | Contents |
|---|---|
| `src/integrations/github/GitHubClient.ts` | The API calls. It can read, create an issue and create a comment; it cannot edit, close or delete |
| `src/integrations/github/GitHubTokenStore.ts` | The token |
| `src/qa/issues/projectRepository.ts` | Which project goes to which repository. The one file to change when the project profiles (#344) land |
| `src/qa/issues/draft.ts` | Title and text |
| `src/qa/issues/matching.ts` | Finds existing issues and decides what may be posted |
| `src/qa/issues/IssueStore.ts` | Links and open posts |
| `src/qa/issues/IssuePublisher.ts` | Preview, approval, post, reconciliation |

## Using it

1. Make a [fine-grained token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-token) for the one repository, with **Issues: Read and write**. Classic tokens are refused, because they reach every repository of the account.
2. Open the **QA** tab, a run and a finding, then **GitHub issue**. Enter the repository as `owner/name`, the labels if wanted, and the token.
3. Tick the evidence to include. None is included otherwise.
4. **Search GitHub**. Chrome asks for access to `api.github.com` the first time.
5. Choose what to do, read the preview, then **Approve and post**.

**Show as text** gives the issue as Markdown at any time, also without a token. Hypotheses and checks that did not run can only be copied, and the text says what they are.

## Where it goes

The repository comes only from what the owner entered for the project key of the run. A report file, finding, page or model cannot set or change it. The first check remembers GitHub's ID of the repository. If the name later leads to another ID, or GitHub answers with a redirect, nothing is posted until the owner enters the repository again.

## What is sent

Summary, impact, audience, severity and priority with the reason, build, route template, viewport, user state, steps, expected and actual result, frequency, the ticked text evidence, acceptance tests, and a visible line with the finding ID. Not sent: images, run and observation IDs, the finding's owner and the reviewer's name.

The text is made from the redacted finding, redacted once more, and escaped, so page text cannot mention people, refer to issues, link or embed anything. In a title, special characters show with a backslash. Names of people or companies in free text are only removed when the checker listed them: read the preview.

Labels are used only when the repository has them. GitHub drops labels without an error when the account has no push access; the read-back reports that.

## Existing issues

| Found | How | What is possible |
|---|---|---|
| Linked | Saved here | Comment if open. If closed, a new issue that refers to it, or a comment |
| Same finding | Has the finding ID and was written by the signed-in account | The same |
| Hint | Has the finding ID, but somebody else wrote it, or it is only in a comment | Link it, or tick that it is not the same problem |
| Similar | Like title or component | Link it. Only a suggestion |

Search covers open and closed issues, and pull requests are left out. GitHub's search index can be late, so the issues of the last two days, and at least the newest 100, are also listed. If anything was not read completely, a duplicate cannot be ruled out and nothing is posted.

The last [retest result](QA-RETESTS.md#comment-on-the-issue) can be posted as a comment on the linked issue, open or closed.

An issue is never closed, reopened, edited or deleted.

## Approval

It holds for one preview: repository ID, name and visibility, account, action, target issue and its state, title, text and labels. It works once and expires after 10 minutes or when the extension's worker restarts. Before the post, all of it is read and built again. Any difference refuses the post.

## When it is not clear whether a post arrived

After a timeout, a lost connection, a server error or a worker restart the finding is held. Nothing else can be posted for it. **Check what happened** only reads: it looks for an issue or comment by the same account, with the finding ID, that is newer than everything that was there before the post. GitHub's own numbers decide what is newer, not the clock of this computer.

It counts as not posted only when two complete checks at least 1 minute apart did not find it, the last one at least 5 minutes after the post. After that a new preview and approval are needed. The 5 minutes are our choice; GitHub gives no figure for how late its lists can be.

Answers 400, 401, 403, 404, 410, 411, 413, 415, 422, 429 and redirects mean that nothing was posted. After a rate limit nothing is asked until the time GitHub named, or for one minute when it named none.

### A POST that the browser repeats

Chromium sends a `fetch` POST with a plain body a second time by itself when a reused connection breaks before the answer. That would make two issues from one approval. A streamed body is not repeated, so the client uses one. Measured on 2026-12-23 with Chromium 158.0.8127.88 in this extension's service worker, against a local HTTP/2 server, one try per case:

| Connection | Plain body | Streamed body |
|---|---|---|
| Closed without an answer | 2 POSTs received | 1 |
| GOAWAY, then closed | 2 | 1 |
| Only the request reset | 1 | 1 |

Streaming needs HTTP/2. Behind a proxy that only offers HTTP/1.1 the post fails before it is sent; the finding is then held like any other lost post.

## Storage

`browser-intelligence-agent-qa-issues` v1 (IndexedDB) holds, per finding, the linked issue and an open post: repository, account, issue number, digests and time, but no text. The token and the repository per project are in `chrome.storage.local`. The audit log records the action and its outcome, without text, repository or account.

## Limits

- Not tried with the real GitHub. The endpoints, headers and rate-limit rules follow [GitHub's public API description](https://github.com/github/rest-api-description) and docs, API version `2026-03-10`. That GitHub accepts a streamed body has not been tried.
- In a repository with more than 1,000 issues and pull requests in two days, or an issue with more than 1,000 comments, posting is refused.
- A held post stays held when its repository can no longer be read. The text can still be copied.
- Between the last read and the post there is a short moment in which somebody else could change the repository. A rename in that moment is refused, because redirects are not followed.
- One token for all projects.

## Measured

`npm run bench:qa-issues`: 30 runs, 300 synthetic issues, Node v22.23.5, Intel Xeon 2.80 GHz (4 vCPUs, shared Linux container), fake-indexeddb, mock without network delay. Not measured in a browser. There is no earlier version to compare with. With the real GitHub the requests decide the time; they are sent one after another.

| Step | p50 | p95 | Requests |
|---|---|---|---|
| Preview | 13.0 ms | 23.1 ms | 8 |
| Approve and post, with the second check and read-back | 8.8 ms | 14.2 ms | 10 |
