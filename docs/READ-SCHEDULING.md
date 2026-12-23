# Read scheduling

Issue: #347. Code: `src/scheduling/`. It runs many independent page reads at
the same time, within limits, and orders sensitive actions. The scheduler is a
library: no feature of the extension starts it yet. Only the batched header
and row read is in use, in the table jobs.

## What it is for, and what not

| Requests | Scheduler |
|---|---|
| Pages of a site audit or another item run | `ReadScheduler` |
| Google Drive and Sheets | `googleRequestScheduler`, unchanged |
| Research conversations | The research loop's scheduler and `LimitedChatDriver`, unchanged. Prompts keep their exact order. |
| Selected review (at most 25 rows, 3 tabs) | `collectSelected`, unchanged |
| LinkedIn and other manual-only sites | Nobody |

`ReadScheduler` refuses the addresses of the other rows, so work cannot be
moved here to get around their limits.

## Limits

| Limit | Value |
|---|---|
| Reads at once, and tabs the scheduler has open | 5 |
| Per origin | 3 |
| Per project | 4 |
| Waiting reads | 1 000; more fail at once |

* The caller can lower the first three (`limits`), never raise them.
* Projects take turns, so a large audit does not hold back a small one.
* **Memory pressure:** one read at a time and no idle tabs.
  `monitorPressure(resourceMonitor)` uses the levels at which the monitor
  already warns: heap 80 %, event loop lag 250 ms, or a research tab Chrome
  discarded. Its samples are up to one minute old, and the heap is often not
  available in the service worker.
* **Rate limit:** after a 429 nothing is sent to that origin until
  `Retry-After` is over. It is never shortened. Without it, the wait is the
  Google scheduler's backoff. The origin then starts with one read at a time.
  A wait over 20 seconds is returned to the readers with the time.
* **Slow pages:** given up after 30 seconds. They use only their origin's
  places.

The scheduler does not retry. The item run does, with its own limit.

## Sharing

Identical reads that overlap share one request. Identical means the same
project, environment, account, address and `what`. Each reader gets its own
copy. Nothing is kept: when the read has ended, the next request reads again.
A request made after a sensitive action never gets a read begun before it.

Each reader keeps its own authorization (`grant`). `authorize` is asked right
before the read starts and again before each reader gets the result or the
error. A reader whose authorization is gone gets a refusal and the others get
the page. When one reader cancels, the read goes on for the others. If that
read then fails, the others read for themselves.

`authorize` must answer from the stored project scope and must not count an
action. With the project profiles (#344) that is `projects.authorize` with
`dryRun`. BrowserController still checks and counts what the read does.

## Tabs

A read asks for a tab with `ctx.tab()`. The scheduler hands out only tabs it
opened, to one read at a time, and reuses a tab only within one project,
environment and account. A tab is closed after 5 idle seconds, and at once
when its read failed or was given up.

Tab ids are kept in `chrome.storage.session`. After a worker restart the new
worker closes the tabs left open. After a browser restart that storage is
empty, so a user's tab that now has the same id is never closed.

## Item runs

```ts
const access = { scope, grant: runId };
const opened = await ItemRun.open({ ...deps, ports: scheduledPorts(ports, scheduler, access) }, plan);
const report = await driveRun(opened.run, scheduler, access);
```

`driveRun` replaces `run.drive()`. Reads run together, `after` keeps dependent
items in order, and writes run one at a time, also across runs. The write port
keeps its own policy and approval path. The scope is asked before a write
starts and again just before it is submitted.

An action holds the line while it waits for its approval. Its port must not
start another action through the scheduler.

## Control

`stats()` gives the queue depth overall, per project and per origin, the
limits in force, tabs and counts. `pause`, `resume` and `stop` work for one
project or for all. `stop` ends reads, drops waiting actions and pauses the
item runs. An action that has started finishes, because interrupting it would
make its outcome unknown.

## Table rows

`readRows` reads several rows in one request where the source can. A request
has at most 100 ranges, the existing limit.

`writeRows` writes an approved batch: one batched read, one write, one
read-back. Every row has its own result:

* **written**: a read after the write shows the row's identity and values;
* **moved**: another record is in the row now, nothing was written there;
* **occupied**: a cell holds something else, nothing was written there;
* **uncertain**: it may have been written. Nothing is sent again.

A changed used column stops the whole batch. A batch over 5 000 rows is
refused, not split. `confirmRows` answers the reconciliation of a batch whose
outcome is unknown. The caller holds the approval, writes the audit entry and
runs the batch as one sensitive action.

Table jobs read the header row and the row in one request instead of two, when
a row starts and when it is finished. Checks, order and writes are the same.

## Benchmark (synthetic)

`npm run bench:reads` audits a controlled site of 100 pages with the same item
run, once with `ItemRun.drive` and once with `driveRun`. The pages come from a
loopback server with fixed delays: 8 to 20 ms, every 20th page 60 ms. All are
on one origin, so 3 reads run at once. Ten reports are filed as writes.
`BENCH_E2E=1` adds the run in headless Chromium tabs. This is not a live
site and says nothing about one.

Medians, 4 virtual CPUs at 2.3 GHz, Node 22, 2026-12-23. The runs of the two
ways alternate.

| | Sequential | Scheduled |
|---|---|---|
| **Node, tabs only counted, 7 runs** | | |
| Whole audit | 1 773 ms | 620 ms (2.9 times the throughput) |
| One read, p95 | 21.5 ms | 21.6 ms |
| Tabs at most | 1 | 3 |
| Peak Node heap above the start | 6.5 MB | 6.5 MB |
| **Headless Chromium, 5 runs** | | |
| Whole audit | 2 919 ms | 1 220 ms (2.4 times) |
| One read, p95 | 52.6 ms | 72.7 ms |
| Tabs at most | 1 | 3 |
| Peak browser memory above the start | 186 MB | 386 MB |

Every run made 100 page requests and 10 writes, and gave the same results. In
Chromium the scheduler runs in Node and Playwright opens the tabs; it is not
the extension.

The benchmark fails when a page is requested twice, an action is done twice, a
limit is passed, the results differ or the throughput is less than twice the
sequential one. `tests/integration/scheduled-item-runs.test.ts` checks the
counts and results in `npm test` too.

## Limits

* The extension does not learn the HTTP status or `Retry-After` of a page it
  opens in a tab. The read port has to report a rate limit as an error with
  `details.status` 429 and, if known, `details.retryAfterMs`.
* A read without a tab that ignores its signal keeps its slot for 5 more
  seconds. After that it may still be running.
* If the worker stops between opening a tab and storing its id, that tab stays
  open.
* The tab an action uses is not counted among the 5.
* The page observation of #346 works inside one tab and saves a second scan of
  the same document. This scheduler works before that and saves a second visit.
