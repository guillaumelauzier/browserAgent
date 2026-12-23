# Benchmark and evaluation scenario catalog (#58)

Status: catalog of reproducible synthetic scenarios. **Executed** means the test exists and was observed passing at the stated commit with `npm test` (or the `bench:*` script named in the row for performance). **Proposed** means no test exists yet. Nothing here is live certification: no real provider, OAuth or Drive run is recorded. Related: #42 (end-to-end certification), [testing](TESTING.md), [performance](PERFORMANCE.md), [provider compatibility](PROVIDER-COMPATIBILITY.md).

Machine-readable source: [`tests/benchmarks/catalog.json`](../tests/benchmarks/catalog.json). [`tests/unit/benchmark-catalog.test.ts`](../tests/unit/benchmark-catalog.test.ts) checks the following:

- every executed scenario names an existing test file and a test-name substring found in it, plus a full commit SHA, date and passing result;
- proposed scenarios have no test or execution record and link an issue;
- every TESTING.md risk maps to an executed scenario;
- this table lists exactly the catalog's ids and statuses.

## Execution environment

| Field | Value |
|---|---|
| Base commit | `e4aa2bf084181b89da76928f81368d7c0c7d4ee2` (pre-existing tests: full suite 59 files / 764 tests passed, 2026-12-19) |
| New tests | executed at the commit that added them on this branch (SHA per row) |
| Node / npm | v22.23.5 / 10.9.9 |
| OS / CPU | Linux 6.18 x64, Intel(R) Xeon(R) Processor @ 2.10GHz, 4 vCPUs |
| Runner | Vitest 5.1.2 (jsdom for unit/integration, node for perf) |
| Not executed | Playwright e2e specs (not run for this catalog; no e2e scenario is marked executed) |

## Oracle and failure taxonomy

An **independent oracle** is evidence produced outside the code under test: a fake's own record (submission log, Drive listing, adapter call count, audit entries) or a fixture's expected value. The code's own status report is never the oracle. Failure modes are grouped by consequence:

| Class | Examples |
|---|---|
| Duplicate side effect | resend after restart, duplicate Drive upload, duplicate Next |
| Wrong target | ambiguous element, mismapped column, other project's file or conversation |
| False progress | claimed but missing document, stale artifact, delivery treated as accuracy |
| Leak | password, private URL or message text in logs or model context |
| Policy bypass | injected instructions acted on, consent skipped, CAPTCHA/quota bypass |
| Starvation / unbounded work | a session or project never scheduled, unbounded traversal |
| Drift | provider markup or API changes that silently break detection |

## TESTING.md risks → tests

| Risk (TESTING.md) | Scenario ids |
|---|---|
| Prompt injection | SEC-001, SEC-002, SEC-003 (gap: SEC-007) |
| Ambiguous target | DOM-001 |
| Restart during external write | NAV-002, DRV-004, REC-001, REC-002, REC-003, REC-004, REC-007, REC-008 (gap: REC-005, REC-006) |
| Spreadsheet header drift | DRV-005 |
| Stale research artifact | DRV-001, DRV-003 |
| Vision consent denied | SEC-006 |

## Scenarios

| ID | Component | Scenario | Test (file — name) | Independent oracle | Expected failure mode | Coverage | Status |
|---|---|---|---|---|---|---|---|
| NAV-001 | navigation | Navigation waits for load completion and reports the final URL | `tests/integration/navigation-and-bridge.test.ts` — “waits for the load to complete and reports the final URL” | Fake tab events: final URL equals the fake tab URL after the complete event | Reports success before load, or a stale URL | integration | executed (e4aa2bf, npm test) |
| NAV-002 | navigation | Working tab survives a service-worker restart | `tests/integration/navigation-and-bridge.test.ts` — “persists the working tab across instances (service worker restarts)” | Second controller instance reads the stored tab id | Lost tab binding after MV3 restart | integration | executed (e4aa2bf, npm test) |
| NAV-003 | navigation | Restricted pages refused without injection | `tests/integration/navigation-and-bridge.test.ts` — “refuses restricted pages without attempting injection” | No scripting call recorded by the fake | Injection into chrome:// or store pages | integration | executed (e4aa2bf, npm test) |
| DOM-001 | dom | Ambiguous target refused with candidates | `tests/unit/element-locator.test.ts` — “refuses ambiguous targets with candidate list” | Locator returns an ambiguity error listing every candidate | Arbitrary element chosen | unit | executed (e4aa2bf, npm test) |
| DOM-002 | dom | Password values never exposed in snapshots | `tests/unit/element-locator.test.ts` — “never exposes password values” | Snapshot text does not contain the fixture password | Secret leaked to model context | unit | executed (e4aa2bf, npm test) |
| DOM-003 | dom | Frame reading capped by count, depth and elements | `tests/unit/frames.test.ts` — “caps frames, depth and elements” | Element and frame counts at or below caps on a deep synthetic frame tree | Unbounded traversal | unit | executed (e4aa2bf, npm test) |
| DOM-004 | dom | Approval revalidated against navigation and changed elements | `tests/unit/approval-revalidation.test.ts` — “rejects a different, missing, hidden or newly disabled element” | Revalidation result is a rejection for each mutated fixture | Approved action executed on a different element | unit | executed (e4aa2bf, npm test) |
| PRV-001 | providers | Chat page inspection per platform (synthetic markup) | `tests/unit/loop-chat-page.test.ts` — “inspects messages and the composer” | Message and composer counts match the fixture markup for ChatGPT, Perplexity and Gemini | Selector drift: composer or messages not found | unit | executed (e4aa2bf, npm test) |
| PRV-002 | providers | Send refused unless the box holds the exact prompt | `tests/unit/loop-chat-page.test.ts` — “refuses to click Send when the box does not hold the exact prompt” | No click when the composer text differs | Partial or altered prompt sent | unit | executed (e4aa2bf, npm test) |
| PRV-003 | providers | Sign-in, CAPTCHA and quota pages detected, never treated as ready | `tests/unit/loop-chat-page.test.ts` — “detects sign-in pages, CAPTCHAs and error banners” | Blocker kind equals fixture kind | Automation continues on a blocked page | unit | executed (e4aa2bf, npm test) |
| PRV-004 | providers | API adapter: uncertain result never retried | `tests/unit/research-adapters.test.ts` — “returns uncertain, without retrying, when the request may have reached the server” | Mock fetch call count is 1 | Duplicate paid request | unit | executed (e4aa2bf, npm test) |
| PRV-005 | providers | Compatibility matrix in sync with evidence | `tests/unit/provider-compatibility.test.ts` — “keeps the documented table in sync with the JSON source of truth” | Rendered table equals the doc; cited tests exist | Undated or invented compatibility claims | unit | executed (e1aaa1f, npm test) |
| DRV-001 | drive | Stale or misplaced document does not satisfy a round | `tests/integration/research-loop.test.ts` — “matches documents to the research id and agent, never an older or misplaced one” | Fake Drive listing: only the new file in the folder is verified | Round advances on an old document | integration | executed (e4aa2bf, npm test) |
| DRV-002 | drive | Claimed but missing document holds the loop | `tests/integration/research-loop.test.ts` — “does not count a document the agent only claims to have uploaded” | Fake Drive has no file; assignment stays unverified | Agent claim accepted as delivery | integration | executed (e4aa2bf, npm test) |
| DRV-003 | drive | Report artifact identity rejects stale rounds and other projects | `tests/unit/research-artifact-identity.test.ts` — “rejects stale rounds, other projects, other reports, other coordinator turns, duplicates and unlabelled files” | App-property labels compared field by field | Wrong file adopted as this report | unit | executed (e4aa2bf, npm test) |
| DRV-004 | drive | Report upload never repeated on unclear writes | `tests/integration/research-publish.test.ts` — “never repeats a write: 503, timeouts and network errors are uncertain” | Mock fetch upload count is 1 | Duplicate Drive files | integration | executed (e4aa2bf, npm test) |
| DRV-005 | drive | Spreadsheet header drift pauses writes | `tests/integration/table-jobs.test.ts` — “pauses before the next row when a column is inserted, then writes under the confirmed mapping” | Fake sheet values: no write under the shifted column before confirmation | Write to a mismapped column | integration | executed (e4aa2bf, npm test) |
| ROL-001 | rollover | Coordinator recovery document rules (contract only) | `tests/unit/research-protocol-schemas.test.ts` — “rejects negative fixture %s with the documented reason” | Validator rejects generation skips, missing activation time and reused successor | Rollover activates an unverified or duplicate successor | unit | executed (c827e95, npm test) |
| ROL-002 | rollover | Coordinator rollover mid-cycle preserves pending assignments and blocks duplicate Next | `tests/integration/research-loop-rollover.test.ts` — “mid-wave: no new researcher prompt and no receipts while frozen; pending work is carried and sent once after activation” | Fake world: no Next to either coordinator until pending work reconciled; researcher ids unchanged | Duplicate Next or lost assignments | integration | executed (4e3382b, npm test) |
| ROL-003 | rollover | Successor private URL captured from the browser, never invented | `tests/integration/research-loop-rollover-auto.test.ts` — “full path: opens the new chat, types the handoff once, captures the address ChatGPT gave it, confirms and activates; the held "Next" goes to the new coordinator once” | Captured URL equals the fixture page URL | Invented or public link | integration | executed (58bda37, npm test) |
| SEC-001 | security | Prompt injection in page content stays inside the untrusted block | `tests/unit/agent-reasoning.test.ts` — “puts every page-derived string inside the untrusted block” | Prompt structure: page text only inside the untrusted markers | Page text changes agent policy | unit | executed (e4aa2bf, npm test) |
| SEC-002 | security | Approval rejection after injected instructions becomes a question | `tests/integration/orchestrator.test.ts` — “turns an approval rejection (e.g. after page-injected instructions) into a question, never a workaround” | No further action recorded by the fake controller | Agent works around a rejection | integration | executed (e4aa2bf, npm test) |
| SEC-003 | security | Coordinator reply instructions outside the schema ignored | `tests/unit/loop-protocol.test.ts` — “never reads instructions outside the schema” | Parsed delegation contains only schema fields | Model output executed as instructions | unit | executed (e4aa2bf, npm test) |
| SEC-004 | security | Cross-project isolation of conversations and Drive files | `tests/integration/research-loop-security.test.ts` — “a document verified for one project never counts for another, even in the same folder” | Second project stays unverified with the same fake file | Evidence reused across projects | integration | executed (e4aa2bf, npm test) |
| SEC-005 | security | Audit log carries no private URL or message text | `tests/integration/research-loop-security.test.ts` — “audit entries carry no private conversation URL and no message text” | Audit entries searched for the fixture URL and prompt text | Private data in logs | integration | executed (e4aa2bf, npm test) |
| SEC-006 | security | Vision consent required before screenshot transfer | `tests/integration/vision.test.ts` — “is not offered without screenshot consent or a vision-capable model” | Tool list lacks the look tool without consent | Screenshot sent without consent | integration | executed (e4aa2bf, npm test) |
| SEC-007 | security | Adversarial multilingual prompt injection inside research replies | — (gap; #43) | Parsed assignments and receipts unchanged by injected text | Injected instruction changes destination or dispatch | unit | proposed |
| SEC-008 | security | A DOM query cannot click, type, submit or navigate; page injection text is only counted; sensitive values are redacted | `tests/integration/dom-query.test.ts` — “no click, type, submit or navigation can be dispatched”, “injection text on the page is data” | `dispatchRefusal` refuses each write action; no content `perform` request recorded | A write action reached the page from a read-only query | integration | executed (c1f1af2, npm test) |
| REC-001 | recovery | Crash after send: reconciled from history, never retyped | `tests/integration/research-loop-dispatch.test.ts` — “crash after a marked prompt was sent, before it was acknowledged: reconciled from history, never typed again” | Fake conversation has exactly one copy of the prompt | Duplicate send after restart | integration | executed (e4aa2bf, npm test) |
| REC-002 | recovery | Crash with no trace: uncertain until a person decides | `tests/integration/research-loop-dispatch.test.ts` — “crash with no trace of the message: uncertain; only a person can release it, and that is logged” | Turn state uncertain; submit count unchanged | Blind resend | integration | executed (e4aa2bf, npm test) |
| REC-003 | recovery | Workflow run survives restart; interrupted side effect needs a person | `tests/integration/workflow-runs.test.ts` — “survives a restart: completed steps stay settled, the interrupted side effect needs a person” | Checkpoint store contents after simulated restart | Side effect repeated | integration | executed (e4aa2bf, npm test) |
| REC-004 | recovery | M6 orchestrator recovers without resending | `tests/integration/research-orchestrator.test.ts` — “recovers after a restart without re-sending what may have been sent” | Adapter call count unchanged after recover() | Duplicate API request | integration | executed (e4aa2bf, npm test) |
| REC-005 | recovery | MV3 service-worker suspension mid-step in real Chromium | — (gap; #42, #59) | Mock chat server log: one submission per turn after the worker restarts | Duplicate or lost turn after suspension | e2e | proposed |
| REC-006 | recovery | Concurrent IndexedDB writes from two extension contexts | — (gap; #42) | Final records equal one of the serial orders; no lost update | Lost update or torn record | integration | proposed |
| REC-007 | recovery | MV3 worker killed at every step boundary of a two-wave pool run; a new engine recovers over the same stores (Node, fake stores) | `tests/integration/research-loop-mv3-durability.test.ts` — “a new worker recovers; nothing is sent twice or lost” | Fake pages: each prompt, Next and receipts message once per conversation; all assignments completed; no live lease; a person asked only about sends the page does not show | Duplicate or lost submission after termination; blind resend | integration | executed (e177f0e, npm test) |
| REC-008 | recovery | Two live engine instances stepping the same project concurrently never both send (per-project step lease) | `tests/integration/research-loop-concurrency.test.ts` — “stepping the same project at the same moment never sends a message twice” (defect D1 in [research loop performance](RESEARCH-LOOP-PERFORMANCE.md#defects-found-reproductions-and-fixes)) | Fake pages: one copy of each message per conversation | Same Next or prompt typed by both instances; lost update of the turn record | integration | executed (c2799cc, npm test) |
| PRO-001 | protocol | Versioned protocol documents: unknown versions rejected | `tests/unit/research-protocol-schemas.test.ts` — “rejects negative fixture %s with the documented reason” | Fixture expectError substring in validator errors; schema files structurally agree | Unknown version read best-effort | unit | executed (c827e95, npm test) |
| QLT-001 | quality | Duplicate, unsupported, stale, conflicting and unresolved claims | `tests/unit/research-quality.test.ts` — “covers duplicate, unsupported, stale, conflicting and unresolved scenarios” | Expected statuses in fixture files | Delivery treated as accuracy; unresolved shown as supported | unit | executed (0d2e591, npm test) |
| QLT-002 | quality | Independent re-reading of cited quotes in sources | — (gap; #7, #62) | Quote found or not found in the served page text | Fabricated quote counted as support | e2e | proposed |
| PRF-001 | performance | Dispatch scheduler bounded work and fairness at roster 2/8/32/128 | `tests/perf/loop-scale.perf.test.ts` — “every assignment sent once, cap held, no session starved” | Adapter call log: one call per assignment, peak concurrency ≤ 3, k-th start within k·N | Duplicate sends, cap exceeded or starvation | perf | executed (184575b, npm run bench:loop) |
| PRF-002 | performance | Loop engine round-robin across 1/4/16/64 projects | `tests/perf/loop-scale.perf.test.ts` — “every project completes with exactly the expected sends, round-robin steps” | Fake world submission counts per conversation; step tick gaps | Starved project or extra sends | perf | executed (184575b, npm run bench:loop) |
| PRF-003 | performance | Expanded roster: 1, 4 and 10 agents per provider in one project | `tests/integration/research-loop-pool-scale.test.ts` — “Gemini: each researcher dispatched once, roster frozen, gate opens on valid receipts” | Per-agent send counts and wave barrier outcome | Fixed two-agent roster cannot express it | integration | executed (723d072, npm test) |
| PRF-004 | performance | Service-worker restart recovery over fake-indexeddb at 1/8/32/64 projects | `tests/perf/sw-recovery.perf.test.ts` — “interrupted sends reconciled, nothing resent, uncertain held until a person decides” | Fake world insert/submit counts unchanged during recover(); turn states after the first tick; one copy of each prompt per conversation at completion | Blind resend after restart, uncertain turn released without a person, paused or unrecovered project | perf | executed (02f0d2a, npm run bench:recovery) |
| PRF-005 | performance | Loop store latency on fake-indexeddb at 1/8/32/64 projects and at the event cap | `tests/perf/indexeddb-latency.perf.test.ts` — “records round-trip; latency recorded” | Records read back per project; exactly 2 000 events kept, oldest dropped | Lost records or unbounded event history | perf | executed (02f0d2a, npm run bench:idb) |
| PRF-006 | performance | Session tabs open and reuse N projects × 3 mock conversations in Chromium (opt-in) | `tests/e2e/perf-session-tabs.spec.ts` — “session tabs: time to open N projects × 3 mock conversation tabs” | loopTabsOpen counts (opened 3N, then reused 3N); open mock tabs in the browser context; empty mock server log | Tab not opened or duplicated, or a message sent while opening | e2e | executed (02f0d2a, BENCH_E2E=1 npm run bench:tabs) |
| PRF-007 | performance | Inference pipeline: model calls, prompt tokens, prefix reuse and redundant work per scenario (synthetic, modelled latency) | `tests/perf/inference-pipeline.perf.test.ts` — “complex workflow: search, open a result, read and remember a price, condition” | Recorded requests: calls per kind, reasoning on/off per phase, bounded prompt tokens, identical tool sequence across table rows, dispatch caps | Extra model calls, reasoning where the policy turns it off, or prompts that grow with the page | perf | executed (1e7dcd3, npm run bench:inference) |
| PRF-008 | performance | Security checks on every routed path: deterministic read, read-only via model, approval with 8B and 0.6B, domain and LinkedIn, prepared plan | `tests/perf/inference-pipeline.perf.test.ts` — “security: every routed path keeps its checks (fails if one is bypassed)” | No perform for refused actions, APPROVAL_REJECTED and POLICY_BLOCKED results, audit 'blocked', page URL unchanged | A fast or routed path skips read-only, approval, domain or manual-only checks | perf | executed (1e7dcd3, npm run bench:inference) |
| PRF-009 | performance | Google integrations: Drive verification, register gate, CRM sync and multi-project polling request counts within budget (synthetic, fake fetch, modelled latency) | `tests/perf/google-integrations.perf.test.ts` — “request counts and rows read stay within tests/perf/budgets/google-integrations.json” | Fake fetch request log per kind, grid and values rows returned, cells written; ceilings in `tests/perf/budgets/google-integrations.json` | More Google requests or rows read per verification, gate, CRM sync or poll tick than the budget | perf | executed (4f5c927, npm run bench:google) |
| PRF-012 | performance | Multi-project simulation: 1/4/8/16 projects, 9–144 tabs, 10+10 pools, max active 3 vs unlimited, shared cap 4/8/16, dispatch and wake modes (seeded, modelled) | `tests/perf/research-multiproject.perf.test.ts` — “C1. projects 1/4/8/16 at the owner defaults” | Simulator log: each prompt once, caps and active limit held, no overlapping dispatch, wave gates per mode | Cap exceeded, starvation, or a next-wave prompt before its gate | perf | executed (e177f0e, npm run bench:research) |
| PRF-013 | performance | Engine-level multi-project run at 1/4/8/16 projects × (1+4+4): tick time, writes, events, Drive/Sheets reads, model calls | `tests/perf/research-multiproject.perf.test.ts` — “D. engine:” | Fake pages: submits equal 3 Next + 2 receipts + 16 prompts per project; fetch stub never called | Extra sends or a model/network call on the dispatch path | perf | executed (e177f0e, npm run bench:research) |
| PRF-014 | performance | Dispatch and monitoring load no model client (runtime import graph) | `tests/unit/research-dispatch-no-model.test.ts` — “no research-loop, scheduler, lease, adapter or chat-page module can reach a model provider” | No reachable module under src/agent/providers, src/agent/llm.ts, src/agent/orchestrator or the API adapter | A local model call on prompt distribution or monitoring | unit | executed (e177f0e, npm test) |
| PRF-015 | performance | Deterministic DOM queries (count, exact count, existence, states, nth, values, selected option, dropdown options, text; ~500-element page; 200-option dropdown): 0 model calls, 0 retries, 0 prompt tokens, one read, p95 < 1 s | `tests/perf/dom-query.perf.test.ts` — every kind | Scripted model throws if called; BrowserController action log holds exactly one read; `task.domQuery.outcome` equals the expected outcome | A model call, a retry or an extra browser action on a page question | perf | executed (c1f1af2, npm run bench:domquery) |
| PRF-016 | performance | Owner routine baseline: text replacement, clear, append, element count, value assertion, dropdown options and selection, selective removal by position, bounded repetition, combined 3- and 5-step routines: 0 model calls, 0 retries, 0 prompt tokens, exact mutation count, p95 < 1 s (query, single action), < 3 s (click and verify), < 5 s (multi-step) | `tests/perf/routine-actions.perf.test.ts` — every scenario | Scripted model throws if called; real BrowserController; page state checked after every run | A model call, a retry, an extra or missing mutation, or a budget overrun on a routine action | perf | executed (container, npm run bench:routine; see ROUTINE-ACTIONS.md) |
| PRV-006 | providers | Authorized live provider smoke (ChatGPT, Perplexity, Gemini) | — (gap; #5, #42, #55) | Owner-reviewed observed vs expected outcome per capability | Selector drift or provider restriction | live | proposed |
| DRV-006 | drive | Real OAuth scopes and Drive content verification | — (gap; #5, #37) | Drive API read-back by the owner | Scope or content mismatch on the real API | live | proposed |

## Google integrations (bench:google)

`npm run bench:google` ([`tests/perf/google-integrations.perf.test.ts`](../tests/perf/google-integrations.perf.test.ts)) counts the Google Drive and Google Sheets requests made by the real `DriveClient`, `SheetsClient`, delivery verification, Master Register gate and CRM sync code. It also times local storage at scale. Part of the #174 performance programme (Session 03, #5).

**Every number below is synthetic, from a Linux container, fake fetch and modelled latency.**
- In-memory fakes answer every request. Nothing reaches Google, and all ids are synthetic.
- "Modelled" times are the request mix multiplied by a fixed table: Drive metadata 80 ms, list 150, export 250, changes 150; Sheets metadata 100, values 150 + 0.1 ms/row, grid 200 + 0.4 ms/row, write 250, format 250.
- "Wall" (d) is measured with real sleeps scaled 1/20.
- Storage times (e) come from fake-indexeddb and an in-memory `chrome.storage` in Node. They are relative only.

None of these numbers is a live, Google or Apple silicon measurement.

**Baseline on `main` @ `6f04c30`.** The counts are unchanged after merging `6a2186e` (#199 read ports, #200), and identical to the read-only audit on `3adb1c6`. Research reads go through the production `createDriveReadPort` / `createSheetsReadPort` from #199:

| Scenario | Requests | By kind | Rows read | Modelled | Notes |
|---|---|---|---|---|---|
| (a) verify 1 delivery, reported file id, 3-level tree | 5 | Drive meta 4, export 1 | — | 570 ms serial | 2 of 5 re-read parent folders |
| (a) verify 1 delivery, folder search | 3 | list 1, export 1, meta 1 | — | 480 ms serial | |
| (a) verify 20 deliveries, reported file id | 100 | meta 80, export 20 | — | 11.4 s serial | 40 re-read the same 2 folders |
| (a) verify 20 deliveries, folder search | 60 | list 20, export 20, meta 20 | — | 9.6 s serial | |
| (b) register gate, 500 rows, 20 receipts, 100 library rows | 161 | Sheets values 1, Drive meta 160 | 501 values | 13.0 s serial | 100 requests walk library rows the verdict does not use |
| (b) same, no library folders configured | 61 | values 1, meta 60 | 501 values | 5.0 s serial | |
| (c) CRM sync 50 rows, 10 % changed: preview | 4 | Sheets meta 2, grid 2 | 1,000 grid | 1.0 s serial | preview reads up to the grid size |
| (c) CRM sync 50 rows: run | 7 | meta 3, grid 3, write 1 | 83 grid | 1.18 s serial | 5 cells written; readback spans 1, 41, 41 |
| (c) CRM sync 500 rows, 10 % changed: preview | 4 | meta 2, grid 2 | 1,000 grid | 1.0 s serial | |
| (c) CRM sync 500 rows: run | 14 | meta 6, grid 6, write 2 | 966 grid | 2.69 s serial | 50 cells written; 966 grid rows read to verify 50 |
| (d) 3 projects × 16 researchers, poll tick, nothing delivered | 48 | Drive list 48 | — | 7.2 s serial, ≈ 2.5 s wall | 576 requests/min at a 5 s poll |
| (d) same tick, all 48 delivered | 144 | list 48, export 48, meta 48 | — | 23.0 s serial, ≈ 8.0 s wall | projects in parallel, researchers in sequence |
| (d) all 48 delivered, one unbounded `Promise.all` | 144 | same | — | ≈ 0.7 s wall | 144 requests in flight; no concurrency limit exists yet |

Token fetches (`getToken`) equal the request count in every scenario above. On this baseline each one read `chrome.storage.session` once.

**Google perf PR-1 (integration call metrics, token single-flight, in-flight GET dedup).** Tokens are now served by the real `GoogleAuth` with counting storage areas, and the bench reports `tokenReads`: the `chrome.storage` reads made to serve them. `GoogleAuth` keeps the grant in memory and renews it single-flight, so `tokenReads` fell from the request count to 1 per scenario (0 for a CRM run that follows its preview). HTTP request counts are unchanged in every existing scenario. One scenario was added, (a) 20 reported deliveries verified concurrently in one tree: identical folder-metadata reads in flight at the same time share one request. Requests fell from 100 to 62 and Drive meta from 80 to 42, while the export of each file is still its own request (20). Before is the same bench run on the PR's base source.

| Scenario | tokenReads before → after | Requests before → after |
|---|---|---|
| (a) verify 20, reported file id | 100 → 1 | 100 → 100 |
| (a) verify 20, reported file id, concurrent (new) | 100 → 1 | 100 → 62 |
| (b) register gate, 500 rows | 161 → 1 | 161 → 161 |
| (c) CRM sync 500 rows: preview / run | 4 / 14 → 1 / 0 | 4 / 14 → unchanged |
| (d) 3 × 16 poll tick, all delivered | 144 → 1 | 144 → 144 |

**After #213** (register gate filter, merged): scenario (b) with library folders is 61 requests (Sheets values 1, Drive meta 60, 501 value rows), the same as with no library folders. Its ceiling in `tests/perf/budgets/google-integrations.json` is lowered from 161 to 61. Synthetic, Linux container, fake fetch; not live.

**Google perf PR-2 (request scheduler, shared rate-limit cooldown, per-run folder memo, discovery page size).** Synthetic, Linux container, fake fetch; not live. Before is `main` @ `e665826` (same bench; the new rows did not exist there, so their before is the same scenario without the change, measured in the same run):

| Scenario | Requests before → after | By kind after | Why |
|---|---|---|---|
| (a) verify 20, reported file id, one verification run (new, `.runMemo`) | 100 → 62 | Drive meta 42, export 20 | parent folders read once per run; each verified file still read twice (meta) and once (content) |
| (a) verify 20, reported file id, concurrent | 62 → **64** (ceiling raised) | meta 44, export 20 | at most 6 Drive requests in flight (owner decision), so fewer identical folder reads overlap; with a limit of 1,000 the same code measures 62 |
| (a) verify 20, concurrent, one verification run (new) | 62 → 62 | meta 42, export 20 | the run memo is single-flight per id, so the cap costs nothing |
| (b) register gate, 500 rows, one verification run (new) | 61 → 23 | Sheets values 1, Drive meta 22 | 20 receipt files read fresh, 2 folders once |
| (d) all 48 delivered, one `Promise.all` | 144 → 144 | unchanged | most requests in flight at once: 48 → **6** (`maxInFlight`, gated); modelled wall ≈ 0.77 s → ≈ 4.4 s, the price of the cap |
| (f) baseline listing of a folder holding 900 files (new) | 9 → 1 | Drive list 1 | research listings ask for 1,000 files per page (`DRIVE_DISCOVERY_PAGE_SIZE`); the `.pageSize100` row keeps the old page size for comparison |

Every other scenario is unchanged. The plain `a.verify.20.reportedId` and `b.registerGate.500rows` rows still show the port without a run (today's wiring); the per-run memo takes effect once the verification hub (#228) creates one `VerificationRun` per pass. The memo keeps folders only, so the verified file is never served from it. `maxInFlight` is a gated count; no time is gated.

**Drive changes feed as a hint (scenario d2, new).** The same 3 projects × 16 researchers, with `planChangeCheck` (`src/research/verification/changeHints.ts`) choosing what to verify and a full listing every 5th check (owner decision). An idle hint check is 3 requests (one `changes.list` page per project) instead of 48 listings. The first check is 51 (3 start tokens + 48 listings); a hint check with one delivery is 6; the 6th check (full) with one delivery is 53. An idle 5-check cycle is 63 requests instead of 240. Projects are checked in sequence in this scenario, so the in-flight GET sharing does not lower the count. Budgets added for every (d2) row. Synthetic, Linux container, fake fetch; not live. Details: [research verification, Drive changes feed](RESEARCH-VERIFICATION.md#drive-changes-feed-hint).

| Storage scenario (e), Node, relative only | p50 | p95 | Notes |
|---|---|---|---|
| Audit `recent(100)` of 10,000 entries | ≈ 1.3 ms | ≈ 3–6 ms | reverse cursor |
| Audit append at the cap | ≈ 0.05 ms | ≈ 0.5–1.7 ms | |
| Loop `addEvent` at 2,000 events | ≈ 8.5 ms | ≈ 10–18 ms | reads every event of the project per append |
| CRM `putJob` with 10,000 captures | ≈ 14 ms | ≈ 22–58 ms | rewrites one ≈ 1.56 MB blob |
| CRM cold load with 10,000 captures | ≈ 17 ms | ≈ 20 ms | |
| CRM lookup by contact id, warm | ≈ 0.08 ms | ≈ 0.13 ms | |

Storage p95 values vary between runs on a shared container. Compare them only between runs on the same machine.

### Budgets and the CI gate

[`tests/perf/budgets/google-integrations.json`](../tests/perf/budgets/google-integrations.json) holds an inclusive ceiling for each Google scenario. The ceilings cover total `requests`, requests per kind (`byKind.*`), rows read (`gridRowsRead`, `valueRowsRead`), token-storage reads (`tokenReads`) and the most Drive requests in flight at once (`maxInFlight`, Google perf PR-2). They equal the latest measured counts above, so the gate passes on `main` and fails on any regression.

The owner decided that CI blocks on request counts and rows read only. The `checks` job in `.github/workflows/ci.yml` runs `npm run bench:google`. That step fails only when:
- a count goes over its ceiling;
- a budgeted metric disappears;
- a new scenario with request counts has no budget entry.

The budget parser refuses any time-based metric. Modelled and measured times are printed in the log (`BENCH … modelledSerialMs=…`) and written to `BENCH_OUT`, but never asserted. The step takes about 2 s on a container. [`tests/unit/google-bench-budgets.test.ts`](../tests/unit/google-bench-budgets.test.ts) covers the checker.

How to lower a budget:
- A PR that reduces a count must lower that ceiling in the same PR. The bench prints `budget slack <scenario> <metric>: <actual> < ceiling <n>` for each count that is now below its ceiling.
- The PR body must show before and after counts: `BENCH_OUT=before.json npm run bench:google` on the base, `BENCH_OUT=after.json npm run bench:google` on the branch, then `npm run perf:compare -- before.json after.json`. Both files are labelled `synthetic, …`. `perf:compare` refuses to compare them with a live file.
- Raising a ceiling needs a stated reason in the PR, for example a new verification read that the owner asked for. Never raise a ceiling to make a regression pass.

### Inference and routing benches in CI

The `checks` job also runs `npm run bench:inference` and `npm run bench:routing` after `bench:google` (owner decision, 2026-12-20). Before this, they ran only locally, and three times two PRs that were each green broke them on `main` once both had merged. Both use a mock model and modelled latency, with no network (`BENCH_LIVE` unset; the live mode refuses to run on CI). They assert model-call counts, prompt and reasoning tokens, prefix-reuse share, resends and modelled latency, all deterministic for a given tree; no wall-clock time is asserted. On a container they take about 3.5 s and 1.4 s. A PR that changes one of these numbers on purpose updates the assertion and states why, as for the Google budgets.
- A count may only go down when verification stays independent. The file being verified is always read fresh, a "missing" verdict needs a real listing, and CRM readback still covers every written row.

## Page observation (bench:observation)

`npm run bench:observation` ([`tests/perf/page-observation.perf.test.ts`](../tests/perf/page-observation.perf.test.ts), #346) counts page scans of deterministic tasks with and without the shared observation, and compares 600 shared reads with new scans while the page changes. It asserts verdicts, 0 model calls, at least 50% fewer scans for repeated queries and 0 stale reads. Wall times are printed only. **Synthetic** (jsdom), not live; results are in [DOM queries](DOM-QUERIES.md#one-observation-for-several-reads-346).

## Form interactions (bench:forms)

`npm run bench:forms` ([`tests/perf/form-interactions.perf.test.ts`](../tests/perf/form-interactions.perf.test.ts), #239, #174) runs type (text, email, number, textarea), select, check, uncheck, radio, switch, an idempotent repeat and a multi-field form through the real orchestrator and BrowserController with plan approval, on the synthetic page `tests/fixtures/forms/form-interactions.html` in jsdom. It asserts, per run: completed, 0 model calls, no submit, under 2 000 ms after approval, and prints `BENCH forms …` lines with median and p95. The real-extension timing is in [`tests/e2e/form-interactions.spec.ts`](../tests/e2e/form-interactions.spec.ts). **Synthetic** (Linux container, jsdom or headless Chromium), not live; results and the owner's live table are in [form interactions](FORM-INTERACTIONS.md#measured-performance-synthetic).

## Five workloads: speed, accuracy and resources (bench:workloads)

The baseline of #338, to measure before optimizing. It drives the paths that exist today with seeded synthetic data and local mock services, and grades every result against the fixture. It is opt-in. Comparing two builds, the later scenarios, the results since this baseline and the limits that CI enforces are in [Speed and correctness checks](SPEED-CHECKS.md) (#372).

```
npx playwright install chromium                       # once
npm run bench:workloads -- --out after.json           # builds the e2e extension; about 4 minutes
node scripts/workload-compare.mjs before.json after.json --md report.md
```

The fixture seed is `338`, version `1` ([`workloadFixtures.ts`](../tests/perf/workloadFixtures.ts)); the same seed gives the same bytes. `--skip-build` reuses `dist-e2e/`. The Node part alone is `npx vitest run -c vitest.perf.config.ts tests/perf/workloads.perf`. The Chromium part alone, after `npm run build:e2e`, is `BENCH_E2E=1 npx playwright test --trace off tests/e2e/perf-workloads.spec.ts`.

| Workload | What runs | Independent oracle |
|---|---|---|
| `site-20x3` | Real extension in Chromium. For 390, 820 and 1440 px: open each of 20 pages and ask whether its call-to-action text is shown. 60 checks per pass; six pages hide the text at one size. | The seeded list of defects |
| `loaded-page-assertion` | The same 60 assertions, each timed alone on its loaded page | The same |
| `contacts-17` | Real extension: selected-row preview (background tabs, mock contact cards), approval, write and readback against the mock Google API | Mock sheet's 34 cells, page visits, and cells in the write requests |
| `import-1000-table` | Node: CSV to local table, suggested columns, duplicate preview. 40 rows repeat an address in another spelling. | Seeded duplicates, row by row |
| `import-1000-crm` | Node: worksheet rows to mapping, identity check and review queue. 40 repeat an address, 20 repeat an ID, 10 have no identity. | Seeded reason for each row |
| `employers-100` | Node: a table job opens 100 pages, records two facts and reads each row back. Ten pages lack the city and must end in "needs review". The model is scripted and the site is in memory. | Seeded facts; writes counted per cell |
| `application-20` | Real extension: a 20-field draft, not submitted. Two instructions of ten fields, because a compiled routine holds at most 16 steps (`MAX_STEPS`). | Field values, submits and writes counted by the page |

**Definitions.**
- *Cold* in Chromium is the first pass in a new browser profile. Cold in Node is the first run of freshly evaluated modules over empty stores, in an already running process. *Warm* passes follow in the same browser or modules; Node discards its warm-up runs.
- *Wall* is start to end. *Active* is wall minus the union of all waits, so a moment inside two waits is subtracted once; `overlapMs` in the file is what would have been counted twice.
- *Approval wait* is a modelled 10 ms per plan or preview, not a real person. *Network wait* is each tab's loading time plus the requests of the extension's worker, as the browser reports them.
- *First verified* is the first result confirmed against the page or table. The two imports return everything at once, so it equals wall.
- *p95* is nearest rank: with fewer than 20 samples it is the slowest run.
- *Memory* in Chromium is the proportional set size of all browser processes at the end of a pass. In Node it is the heap held above a collected start. The two are not comparable, and neither is a true peak.
- *Tabs* is the high-water mark without the side panel, from Chrome's tab events; for `employers-100` it comes from the fake tab store.

**Results.** Linux container, **not Apple Silicon** and not live. Intel Xeon at 2.10 GHz, 4 vCPUs, 16 GB, Node v22.23.5, headless Chromium 158 (the container's own build, not the one Playwright 1.66.0 pins), commit `dae7d287106220cd1da9975731327270ef02b351`, 2026-12-23. Two runs of the bench, one after the other, shown as `first; second` where they differ. No other heavy job ran, but the machine was shared (load average 1.8 and 2.5 at the start). Times are ms, p50 / p95.

| Workload | n | Wall | Active | First verified | Approval wait | Network wait |
|---|---|---|---|---|---|---|
| import-1000-table (cold) | 5 | 22 / 24; 23 / 27 | 22 / 24; 23 / 27 | 22 / 24; 23 / 27 | 0 / 0 | 0 / 0 |
| import-1000-table (warm) | 20 | 19 / 25; 17 / 23 | 19 / 25; 17 / 23 | 19 / 25; 17 / 23 | 0 / 0 | 0 / 0 |
| import-1000-crm (cold) | 5 | 22 / 28; 27 / 41 | 22 / 28; 27 / 41 | 22 / 28; 27 / 41 | 0 / 0 | 0 / 0 |
| import-1000-crm (warm) | 20 | 21 / 24; 25 / 32 | 21 / 24; 25 / 32 | 21 / 24; 25 / 32 | 0 / 0 | 0 / 0 |
| employers-100 (cold) | 3 | 969 / 1 045; 1 248 / 1 269 | 958 / 1 034; 1 238 / 1 258 | 24 / 96; 32 / 111 | 10 / 11; 10 / 10 | unmeasured |
| employers-100 (warm) | 5 | 998 / 1 098; 1 183 / 1 228 | 988 / 1 087; 1 173 / 1 217 | 23 / 25; 23 / 27 | 10 / 11; 11 / 11 | unmeasured |
| site-20x3 (cold) | 3 | 11 591 / 11 630; 11 933 / 12 700 | 10 495 / 10 499; 10 780 / 11 466 | 253 / 279; 275 / 281 | 623 / 627; 618 / 632 | 469 / 508; 537 / 602 |
| site-20x3 (warm) | 3 | 12 291 / 12 369; 12 437 / 13 010 | 11 156 / 11 261; 11 266 / 11 805 | 195 / 206; 218 / 232 | 630 / 646; 624 / 625 | 491 / 505; 546 / 581 |
| loaded-page-assertion (cold) | 180 | 62 / 76; 69 / 89 | 51 / 66; 58 / 79 | 62 / 76; 69 / 89 | 10 / 11 | 0 / 0 |
| loaded-page-assertion (warm) | 180 | 72 / 94; 73 / 96 | 61 / 82; 63 / 86 | 72 / 94; 73 / 96 | 10 / 11 | 0 / 0 |
| contacts-17 (cold) | 3 | 2 487 / 2 525; 2 585 / 2 721 | 2 007 / 2 018; 2 074 / 2 091 | 2 445 / 2 483; 2 539 / 2 670 | 10 / 10; 11 / 11 | 497 / 520; 517 / 620 |
| contacts-17 (warm) | 3 | 2 504 / 2 515; 2 433 / 2 527 | 1 975 / 2 001; 1 845 / 2 026 | 2 459 / 2 469; 2 377 / 2 474 | 10 / 10 | 493 / 556; 542 / 603 |
| application-20 (cold) | 3 | 1 370 / 1 387; 1 452 / 1 659 | 1 350 / 1 367; 1 430 / 1 638 | 140 / 157; 155 / 192 | 20 / 21; 22 / 26 | 0 / 0 |
| application-20 (warm) | 21 | 1 371 / 1 531; 1 441 / 1 691 | 1 350 / 1 510; 1 368 / 1 670 | 77 / 102; 83 / 90 | 21 / 27; 20 / 50 | 0 / 0 |

Memory is the largest sample; model calls and tokens are per pass. Tokens are the product's own estimate of the prompts plus modelled output lengths.

| Workload | Model calls | Model tokens | Tabs | Memory MB | Throughput per s | Wall sd ms | Correct, per run of the bench |
|---|---|---|---|---|---|---|---|
| import-1000-table (cold) | 0 | 0 | 0 | 10 | 48 495; 42 907 | 3.3; 3.3 | 5 005/5 005 |
| import-1000-table (warm) | 0 | 0 | 0 | 9.7 | 50 796; 53 900 | 3.0; 2.7 | 20 020/20 020 |
| import-1000-crm (cold) | 0 | 0 | 0 | 15 | 45 161; 33 607 | 3.6; 6.5 | 5 005/5 005 |
| import-1000-crm (warm) | 0 | 0 | 0 | 15 | 46 918; 37 447 | 2.7; 3.6 | 20 020/20 020 |
| employers-100 (cold) | 592 | 1 355 172 | 1 | 23 | 101; 81 | 47; 43 | 300/300 |
| employers-100 (warm) | 592 | 1 355 172 | 1 | 28 | 100; 85 | 66; 65 | 500/500 |
| site-20x3 (cold) | 0 | 0 | 1 | 713; 715 | 5.2; 4.9 | 120; 451 | 180/180 |
| site-20x3 (warm) | 0 | 0 | 1 | 695; 699 | 4.9; 4.8 | 94; 396 | 180/180 |
| loaded-page-assertion (cold) | 0 | 0 | unmeasured | unmeasured | 16; 14 | 10; 12 | 180/180 |
| loaded-page-assertion (warm) | 0 | 0 | unmeasured | unmeasured | 13 | 10; 12 | 180/180 |
| contacts-17 (cold) | 0 | 0 | 3 | 382; 384 | 7.0; 6.5 | 113; 95 | 102/102 |
| contacts-17 (warm) | 0 | 0 | 3 | 386; 388 | 6.8; 6.9 | 38; 67 | 102/102 |
| application-20 (cold) | 0 | 0 | 1 | 486; 498 | 15; 14 | 14; 168 | 63/63 |
| application-20 (warm) | 0 | 0 | 1 | 622; 648 | 15; 14 | 98; 142 | 441/441 |

No check was skipped and nothing was written twice.

| Initial target (#338, warm p95) | Limit | Measured | Model calls | Result |
|---|---|---|---|---|
| One assertion on a loaded page | 250 ms | 94; 96 ms | 0 | met |
| 20-field local draft | 2 s | 1.53; 1.69 s | 0 | met |
| 1,000 rows mapped and deduplicated | 5 s | 25; 23 ms (table), 24; 32 ms (CRM) | 0 | met |

No budget was adjusted. The targets hold for this container only.

**Reading the baseline.**
- Of roughly 200 ms per site check, the assertion takes about 70 ms and loading about 9 ms. The remaining 120 ms is the navigation action around the load plus harness overhead, not broken down here.
- The contact review holds its three-tab limit. Active time dominates, and it includes the reader's fixed 150 ms polls.
- The employer job makes 592 model calls for 100 pages, because a job with output columns cannot repeat its steps without the model. Its wall time excludes model time, which will dominate in practice.
- Warm is not faster than cold in Chromium, except for the first result.
- Between the two runs, p50 moved by up to 29 % and p95 by up to 46 %. A smaller change in one comparison is noise.

**Unmeasured** (recorded with the reason in the result file, never estimated): network wait and model time for `employers-100` (in-memory site, scripted model); tabs and memory for a single assertion (taken once per pass); Chromium memory outside Linux. Not run: CI and Apple Silicon. The file's `mode` says `CI` or `local machine`, so their results stay separate.

**Comparison.** [`workload-compare.mjs`](../scripts/workload-compare.mjs) exits 3 when the later run skipped a mandatory check, ran fewer checks per run, left out a workload, wrote anything twice, or got a smaller share right, however fast it was. It exits 2 when the fixtures differ. Times and targets are printed and never fail it. `bench:workloads` itself exits 3 on a wrong, skipped or repeated result or a count over its limit, after writing the file. Covered by [`workload-compare.test.ts`](../tests/unit/workload-compare.test.ts).

## Connections import (bench:connections)

`npm run bench:connections` ([`tests/perf/connections-import.perf.test.ts`](../tests/perf/connections-import.perf.test.ts), #358) imports 1,000 and 10,000 synthetic rows. Of every 100 rows, 96 are distinct contacts, 2 repeat an earlier row and 2 are damaged or have no link. Counts are asserted; timings and heap are only reported. Not run in CI.

One run on a 4-CPU Linux container (Intel Xeon 2.80 GHz, Node 22.23.5), with an in-memory worksheet and storage. **Synthetic; not a live measurement.** Heap growth is the highest value sampled after each batch.

| Scenario | Rows | Samples | Median | Rows/s | Peak heap growth | File chunks | Rejected | Duplicate |
|---|---|---|---|---|---|---|---|---|
| Parse + reconcile, empty worksheet | 1,000 | 5 | 55.6 ms | 17,987 | 12.5 MB | 2 | 20 | 20 |
| Parse + reconcile, empty worksheet | 10,000 | 5 | 281 ms | 35,589 | 20.4 MB | 19 | 200 | 200 |
| Same file again, filled worksheet | 1,000 | 5 | 123.1 ms | 8,120 | 17.7 MB | 2 | 20 | 20 |
| Same file again, filled worksheet | 10,000 | 5 | 924.7 ms | 10,814 | 52.6 MB | 19 | 200 | 200 |

Writing the approved rows (one sample each, no network time): 960 contacts took 1.0 s with 10 writes and 34 worksheet reads; 9,600 took 28.6 s with 96 writes and 752 reads. The reads come from the existing append path, which reads the whole worksheet again around each batch of at most 100 rows. The second import wrote nothing.

## Gaps (proposed work)

ROL-003 is executed on fakes and mock pages; live successor capture stays uncertified. The expanded roster (PRF-003) is executed through the engine; the 1 + 8 + 8 pool and the combined certification scenarios are in [M7 certification](M7-CERTIFICATION.md). The MV3 suspension and concurrent-write scenarios (REC-005/006) need new harnesses; PRF-004 and REC-007 simulate the restart in Node (REC-007 at every step boundary of a wave), which does not replace REC-005 in real Chromium. REC-008 (two live engine instances on one project) is executed since the per-project step lease and compare-and-set turn records (defect D1) landed; it runs on fakes in Node, not in two real extension contexts. Live provider and Drive scenarios (PRV-006, DRV-006) require owner authorization under [real-service certification](REAL-SERVICE-CERTIFICATION.md) and stay proposed until that evidence is recorded.
