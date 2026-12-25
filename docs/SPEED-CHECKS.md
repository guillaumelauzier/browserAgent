# Speed and correctness checks (#372)

How to compare two builds, which limits CI enforces, and how the owner measures on a laptop. The workloads and the first baseline are in [Benchmarks](BENCHMARKS.md#five-workloads-speed-accuracy-and-resources-benchworkloads).

Everything here is **synthetic**: seeded data, local pages, a scripted model and mock Google. No number on this page is a real provider's or a real site's time.

## Commands

| Goal | Command | Time |
|---|---|---|
| Compare two builds | `npm run bench:builds -- --before <git ref> [--after <git ref>] [--rounds 4] [--out-dir dir]` | 4 to 8 minutes per round |
| Measure this checkout | `npm run bench:workloads -- --out result.json` | about 4 minutes |
| Check a result against the fixed limits | `npm run bench:limits -- check result.json` | seconds |
| Make time limits for one machine | `npm run bench:limits -- calibrate r1.json r2.json r3.json r4.json --out limits.json` | seconds |
| Check the times too | `npm run bench:limits -- check result.json --times limits.json` | seconds |

`bench:builds` builds each ref in its own temporary worktree and lets them take turns, so a machine that slows down affects both. It writes `report.md` and every result file. The earlier ref must be `dae7d287` or later, where the workloads were added. The files hold times, counts, commit, processor and browser version. They hold no page text, addresses or account data.

**When a build may be called faster.** Only when both did the same checks, all correct, *and* no round of one overlaps a round of the other. Otherwise the report says "no clear difference" or "not compared".

## Scenarios added to the five workloads

| Workload | What runs in the installed extension | What must be true |
|---|---|---|
| `run-after-restart` | A four-page project check. Chrome's service worker is stopped after two pages. | The first results are visible before the run ends. After the stop it continues by itself, keeps both findings, and loads no finished page again. |
| `two-projects` | Two project checks at once on two sites, one answering 1.5 s late. | Each run holds only its own pages and findings. The fast one, started last, ends first. |
| `slow-provider-job` | A four-row table job with a provider that answers 250 ms late. | The first row is written while the last is still empty. Waiting for the provider is reported apart from local time. |
| `stop-slow-job` | Stop, while the provider would take 5 s. | The waiting request is cut off, the finished row is kept, and nothing more is sent or written. |

## What CI enforces

Fixed limits are in [`workloads.json`](../tests/perf/budgets/workloads.json). They are counts, so they hold on any machine. They run inside the existing `npm test` and `npm run test:e2e`; the workflow file is unchanged.

| Guard | Where |
|---|---|
| Model calls, prompt size, open tabs | Limits per workload |
| Wrong or missing rows | Every result is compared with the seeded answer |
| Unverified success | `employers-100`: ten pages lack a fact and must end in "needs review" |
| Lost evidence | `run-after-restart`: both findings survive the stopped worker |
| Duplicate sends | Cell writes, form writes and submits, and repeated page loads are counted by the page or the mock service |
| Data leakage | A marked private text must not reach the provider or the extension's storage; two projects must not mix |

In CI the browser part is one pass of the contacts, the application and the four scenarios. The 60 site checks and the repetitions stay in `bench:workloads`.

**Times are not enforced in CI.** `calibrate` needs at least four correct runs on one machine and sets each limit at 1.5 times the slowest. It refuses to be used on another machine. A shared CI runner is a different machine from run to run, so a limit there would fail for no reason or catch nothing. Only one broad check applies: Stop must end within 2.5 s of a 5 s wait.

## Results: `dae7d287` and `ea1af9d8`

2026-12-23. The earlier build is the one that added the workloads. The later one has everything merged on the same day up to the run panel's audit. Four rounds each, in turns, with the same benchmark code. Linux container (Intel Xeon 2.10 GHz, 4 CPUs, 16 GB, Node 22.23.5, headless Chromium 158). **Not Apple Silicon and not live.**

Both builds got every check right in every round and wrote nothing twice. Model calls, model tokens and open tabs did not change. Times are the median of the rounds' p50, with the lowest and highest round.

| Workload | Before | After | Difference |
|---|---|---|---|
| 17 contact reviews, first pass | 2.40 s (2.36 to 2.45) | 1.68 s (1.57 to 1.73) | **30 % faster** |
| 17 contact reviews, later passes | 2.40 s (2.25 to 2.42) | 1.65 s (1.55 to 1.72) | **31 % faster** |
| 20-field application, first pass | 1.22 s (1.16 to 1.26) | 1.08 s (0.97 to 1.14) | **11 % faster** |
| 20-field application, later passes | 1.16 s (1.11 to 1.20) | 1.01 s (0.96 to 1.05) | **13 % faster** |
| 60 site checks, first pass | 10.88 s (10.84 to 10.96) | 10.81 s (10.63 to 11.01) | no clear difference |
| 60 site checks, later passes | 11.41 s (11.23 to 11.46) | 11.35 s (10.99 to 11.48) | no clear difference |
| One check on a loaded page | 56 ms and 64 ms | 56 ms and 64 ms | no clear difference |
| 100 employer pages | 1.34 s and 1.10 s | 1.21 s and 1.06 s | no clear difference |
| Imports of 1,000 rows | 22 to 32 ms | 23 to 28 ms | no clear difference |

- **Where the gain comes from.** It is all local time; waiting for the mock services stayed the same (about 0.45 s for the contacts). The likely causes are the faster contact reader (#359) and the shared page observation (#346). They were not measured one by one.
- **First result.** 31 % sooner for contacts. No clear difference for the application.
- **Regressions.** None in time. The largest memory sample rose from 23 to 31 MB for the employer pages (first pass, Node heap) and from 711 to 729 MB for the site checks (whole browser). These are single largest samples, so they are not proof of a trend.
- **Not in these numbers.** The read scheduler (#347). It now runs checks in background tabs when the owner chooses that. Its benchmarks are in [Read scheduling](READ-SCHEDULING.md).

### The added scenarios

Commit of this change, same machine, five passes each. There is no earlier figure to compare with.

| Workload | Whole run, first pass | Later passes, p50 / p95 | First result, p50 | Waiting for services | Model calls |
|---|---|---|---|---|---|
| `run-after-restart`, 4 pages | 4.93 s | 4.94 / 5.12 s | 2.3 s | under 0.1 s | 0 |
| `two-projects`, 6 pages | 7.87 s | 8.05 / 8.15 s | 1.3 s | 4.5 s | 0 |
| `slow-provider-job`, 4 rows | 5.57 s | 5.41 / 5.44 s | 1.8 s | 4.6 s | 18 |
| `stop-slow-job` | 17 ms | 17 / 20 ms | – | 0 | – |

- Project checks watch each page for one second, so most of their "local time" is that wait.
- After the worker was stopped, the next page was finished 1.3 to 1.4 s later, one second of it watching. The open run panel asks for the state and so wakes the worker. With the panel closed, an alarm does it later; that delay is not measured here.
- The provider here is a local server that waits 250 ms. Cost is unknown, because no real provider was used.

The time limits calibrated from the four later rounds accepted this new run.


## On the owner's laptop

**Not run.** No Apple Silicon result exists yet. On AC power, with Low Power Mode off and other apps closed:

```bash
git switch main && git pull --ff-only && npm ci && npx playwright install chromium
```

```bash
npm run bench:builds -- --before dae7d287 --rounds 4 --out-dir ~/bia-speed
```

Then make the laptop's own time limits from the four later runs, and use them for later builds:

```bash
npm run bench:limits -- calibrate ~/bia-speed/after-*.json --out ~/bia-speed/limits.json
```

Send `report.md` only after reading it. Browser memory is measured on Linux only and is reported as unmeasured on macOS.

## Live test, by hand

Mock results say nothing about a real provider. A live test is separate, owner-run, and never part of CI:

1. Follow the [M3 Pro runbook](PERF-M3-RUNBOOK.md) for the build, machine, provider and its scope rules: synthetic pages and test Google data only.
2. Run the same task on both builds, in turns, at least four times each. Write down the time to the first verified result, the total time, and the task card's model time and approval time.
3. Record the provider's own usage figures for cost. If it reports none, write "unknown".
4. During one run, press Stop. During another, restart the extension's service worker from `chrome://serviceworker-internals`. Note anything lost, repeated or continued without approval.
5. Never submit an application or message a real person for a test. Stop at the first unexpected action.
6. Keep live figures in their own table, marked **live**. Do not put them next to mock figures as before and after.

A live comparison counts only if both builds finished the same rows with the same facts.
