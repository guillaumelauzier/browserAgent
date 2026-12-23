# Speed and correctness checks (#372)

How to compare two builds, which limits CI enforces, and how the owner measures on a laptop. The workloads and the first baseline are in [Benchmarks](BENCHMARKS.md#five-workloads-speed-accuracy-and-resources-benchworkloads).

Everything here is **synthetic**: seeded data, local pages, a scripted model and mock Google. No number on this page is a real provider's or a real site's time.

## Commands

| Goal | Command | Time |
|---|---|---|
| Compare two builds | `npm run bench:builds -- --before <git ref> [--after <git ref>] [--rounds 4] [--out-dir dir]` | about 5 minutes per round |
| Measure this checkout | `npm run bench:workloads -- --out result.json` | about 3 minutes |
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
| `stop-slow-job` | Stop, while the provider would take 5 s. | It stops without waiting, keeps the finished row, and sends and writes nothing more. |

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

<!-- RESULTS -->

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
