# Item runs: recovery for crawls, rows, issues and submissions

Issue: #345. Code: `src/recovery/`. It is a library and adds no message,
permission or screen of its own. The [run panel](RUN-PANEL.md) uses it for
reads; no external action uses it yet.

A run is a plan of many items. Each item reads something or performs one
external action. The adapter keeps a durable record of every item, so a closed
tab, a lost connection or a service worker restart does not lose finished work
or repeat an action.

## What it reuses

* The rules of the [workflow checkpoints](WORKFLOWS.md) (#19): intent before
  effect, settled work is never repeated, an unclear outcome is never repeated
  silently, nothing continues on its own after a restart. The workflow records
  themselves are not reused: a workflow run has one step in flight and stops
  at the first unclear one, while a crawl has many independent items.
* The fenced leases of `src/research/orchestration/leases.ts`.
* `promptFingerprint` for plan and content fingerprints.

`WorkflowRunner`, `TableJobRunner` and the research loop are unchanged.

## Use

```ts
const opened = await ItemRun.open(deps, plan, { previousWorkerGone: true });
if (!opened.ok) return;                  // held, cross_project, other_account, newer_version, invalid
if (opened.restarted) await opened.run.resume(); // when a person asks to continue
const report = await opened.run.drive();
await opened.run.close();                // gives up the lease
```

The caller supplies ports: `account`, `targetVersion`, `read`, `write`,
`reconcile` and `release`.

A write reaches the world only through `ctx.submit(effect)`. Opening the page,
filling the form and asking for approval come before it and can be repeated.
`submit` then, in this order:

1. checks the signed-in account and the target's fingerprint;
2. stores the intent (item, plan revision, destination, account, content
   fingerprint) in the transaction that proves and renews the lease;
3. calls `effect`, which does only the submission;
4. stores the outcome.

The adapter approves nothing. The write port runs the existing policy and
approval path on every attempt, a repeated one included.

## Outcomes

| What happened | Next |
|---|---|
| A read, or a write before `submit`, failed | Retried with backoff, at most 4 attempts. A policy or approval refusal is final. |
| `effect` returned a receipt for this destination, account and content | `confirmed`, never done again |
| The receipt is for something else | `held` |
| `effect` threw `WriteRejected` (the destination answered and refused) | Not done. Retried if marked retryable. |
| `effect` threw anything else, or the worker stopped | `uncertain`, then reconciled |

`reconcile` looks for the write and answers:

* **landed**, with a receipt: confirmed if the receipt matches the intent;
* **not landed**, with the destination, the account and what was looked at:
  sent again, but only 15 seconds or more after the intent, because a request
  that timed out can still arrive;
* **unknown**, or an answer without proof: held for a person.

A run never reconciles under another account. Not seeing a write there proves
nothing.

A person settles a held or failed item with `resolve(itemId, attempt,
decision)`: `done`, `send` or `skip`. `attempt` is the one they were shown, so
a second click cannot answer a later question.

## Stopping and waiting

* **Pause and cancel** stop waits, reads and writes that were not submitted. A
  submission in progress finishes, because interrupting it would make its
  outcome unknown.
* **Backoff** is stored. `Retry-After` holds back the whole run and is never
  shortened. `drive` waits at most 20 seconds itself; for longer waits it
  returns `nextAttemptAt`, and the caller sets an alarm.
* **Login, challenge, permission:** the run goes to `handoff` and stays there,
  also over a restart, until `resume`. Nothing is automated.
* **Tabs:** only what the run registered with `ctx.own` is released, when the
  run completes or is cancelled. An id from an earlier browser session is
  forgotten, not closed: it may now be a user's tab.
* **Leases:** one worker per run, 60 seconds, renewed by every commit. A worker
  that lost it cannot store anything, so it cannot submit.
  `previousWorkerGone` takes the lease over at once. Use it only when the old
  worker is certainly gone, as when the service worker has just started.

## Changed plan

Opening a run with another revision, or with other items under the same
revision, pauses it with `plan_changed`. After the new plan is approved,
`adoptPlan()` applies it. Confirmed items stay confirmed, changed reads are
read again, removed items are skipped. A write that was done, or found to be
done, with other content is held.

## Report

`report()` gives the count per state, `completedNow`, `skippedAlreadyDone`
(settled before this worker opened the run), `unresolved` with a reason for
each item (held, uncertain, failed, blocked) and `restart` with its count and
duration.

## Mapping to the run evidence contract (#337)

The adapter keeps its own records and stores no `RunRecord`. Every item keeps
its attempts with start, end, outcome, error code, receipt and what settled an
uncertain outcome. With the run's project and the item's kind and destination,
a `RunRecord` can be built from them. The caller adds what the adapter does not
know: run kind, objective, step titles, environment and approval waiting time.

| Here | #337 |
|---|---|
| `kind: 'read'` / `'write'` | effect `read` / `external`; only the read is idempotent |
| `attempts[].outcome` | the same names. A refused write (`WriteRejected`) and one proven not to have landed are `not_performed`. |
| `pending` | `queued` before the first attempt or after a `not_performed` one, `running` during one, `blocked` when the report lists it as blocked |
| `submitting`, `uncertain` | `uncertain` |
| `held` | `uncertain` if the last attempt is uncertain, otherwise `blocked` |
| `confirmed` | `executed`. It becomes `verified` only through a check: the receipt, a reconciliation or a person's answer can be its evidence. |
| `failed` | `failed` |
| `skipped` | `cancelled`, but `uncertain` if the last attempt is still uncertain |
| run `paused`, `handoff` | `blocked` |
| run `completed` | what its items allow. It means that nothing is left to do, not that everything succeeded. |

An uncertain attempt changes only on something observed after it: a
reconciliation or a person's answer, stored with its time in `settled`.

## Scheduling (#347)

`ready()` lists the items that may start; `kind` (`isRead`) tells reads from
writes. `execute(id)` runs one attempt. Reads may be executed at the same time.
Writes queue behind each other whatever the caller does. `after` keeps
dependent items in order. `driveRun` does this within limits: see
[read scheduling](READ-SCHEDULING.md).

## Storage

Its own IndexedDB database, `browser-intelligence-agent-item-runs`, version 1,
with the stores `runs`, `items` and `leases`. Payloads are never stored, only
fingerprints. Destinations, receipts, error texts and the values reads return
(at most 100 000 characters each) are stored on the device. Before a feature
uses it, that feature must add its runs to the
[privacy inventory](../PRIVACY.md) and to the delete controls.

## Limits

* At most once depends on the ports: `effect` must do only the submission and
  end within the lease time, and `reconcile` must not claim proof it does not
  have.
* The same item in two different runs is two items.
* Tested with synthetic destinations only. No live Sheet, issue tracker or job
  site was used.
