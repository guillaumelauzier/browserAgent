# Architecture — Browser Intelligence Agent

Status: M0–M4 and M6 implementations exist; historical test evidence is recorded in ROADMAP.md and MILESTONE-6-REPORT.md. M5 is in progress: the workflow engine, per-workflow budgets and permission profiles, and a first Workflows page exist; authoring from a finished task does not yet ([WORKFLOWS.md](WORKFLOWS.md)); M4 OCR and CDP are deferred. See AUDIT.md for current verification status.
This document is the source of truth for module boundaries. If code and this
document disagree, fix one of them in the same change.

## 1. Repository assessment (Milestone 0)

The repository started empty (`README.md`, `LICENSE` only). Everything below was
designed from the product brief. There was no existing code to preserve, so the
layout follows the brief's suggested structure with two deliberate deviations:

* Entry points (things Chrome loads directly) live in `extension/`; all reusable
  logic lives in `src/`. Entry points are thin and only wire dependencies.
* There is one `package.json` at the root rather than a nested
  `browser-intelligence-agent/` folder — the repo *is* the project.

## 2. Runtime topology

```
┌──────────────────────────── Chrome ─────────────────────────────┐
│                                                                 │
│  Side panel (React)          Background service worker          │
│  extension/sidepanel   ◄──►  extension/background               │
│   - chat / control UI  port   - BrowserController (facade)      │
│   - timeline           +msg   - TabManager / Navigation         │
│   - approvals                 - SecurityPolicy / Approvals      │
│   - settings                  - AuditLog (IndexedDB)            │
│                               - Agent orchestrator              │
│                                     │ chrome.tabs.sendMessage   │
│                                     ▼                           │
│                         Content script (per tab, on demand)     │
│                         extension/content                       │
│                          - DOMInspector / ElementLocator        │
│                          - Click / Typing / Scroll / Form       │
│                          - PageStateObserver                    │
└─────────────────────────────────────────────────────────────────┘
```

* **Side panel** — presentation only. It never touches pages directly; it sends
  typed requests to the background and subscribes to an event stream over a
  long-lived `chrome.runtime.Port`.
* **Background service worker** — the single authority. Owns policy checks,
  approvals, audit logging, tab bookkeeping and (from M2) the agent loop. Because
  MV3 service workers are terminated when idle, durable task and research state is persisted; pending approvals and process-local locks are volatile and must fail safely: settings live in `chrome.storage.local`, audit/task
  state in IndexedDB.
* **Content script** — injected on demand with `chrome.scripting.executeScript`
  (never declared with `<all_urls>` in the manifest). It runs in the extension's
  isolated world, performs DOM reads/interactions and reports structured
  results. It holds an element-reference table that is valid only for the
  current document.

## 3. Interaction strategy: hybrid engine

| Layer | Used for | Milestone |
|---|---|---|
| DOM intelligence | Primary targeting: role + accessible name, label, text, placeholder, CSS selector, snapshot refs | M1 |
| Browser control | Tabs, navigation, history, screenshots, waits | M1 |
| Visual intelligence | Fallback targeting when DOM is opaque (canvas, shadow-heavy, obfuscated markup), OCR, layout understanding | M4 |

The `ElementLocator` scores candidates and **refuses ambiguous targets**: if two
or more candidates tie for best score and the caller did not specify `nth`, the
action fails with `AMBIGUOUS_TARGET` and returns the candidates so the planner
(or the user) can disambiguate. It never "just picks the first one".

### Decision: synthetic DOM events vs. Chrome DevTools Protocol input

* **Option A — DOM events from the content script** (chosen for M1). No extra
  permission, no "is being debugged" infobar, works on every page we may script.
  Events are `isTrusted: false`; a minority of sites ignore them, and some
  browser behaviours (file pickers, full-screen, clipboard writes) require real
  user activation.
* **Option B — `chrome.debugger` + CDP `Input.dispatchMouseEvent`**. Trusted
  input and pixel-level precision, but requires the `debugger` permission (scary
  install warning), shows a persistent infobar, and detaches when DevTools opens.

Recommendation: A as the default, B as an **opt-in fallback** (M4, alongside
coordinate-based vision targeting, where pixel precision matters). The
`ClickController` interface already allows a `strategy` field for this.

### Decision: how page scripts are loaded

* Declared `content_scripts` on `<all_urls>` — simplest, but needs blanket host
  permission at install time and runs on every page the user visits.
* **On-demand `scripting.executeScript({ files: ['content.js'] })`** (chosen) —
  only runs in tabs the agent is operating, and only on origins the user has
  granted. A ping/inject handshake makes injection idempotent.

### Decision: build tooling

Plain Vite with two builds instead of a CRX plugin: one ES-module build for the
side panel + service worker (MV3 supports `"type": "module"` workers), and one
IIFE build for the content script (content scripts cannot use ES imports). The
manifest is emitted by a ~30-line local Vite plugin. This avoids a dependency
that historically lags Vite majors.

## 4. Module map

```
extension/                 Chrome entry points (thin wiring only)
  manifest.json            Template; version/permissions finalised at build
  background/index.ts      Service worker: composes BrowserController, router
  content/index.ts         Content script: composes DOM modules, message handler
  sidepanel/               React app entry (index.html, main.tsx)

src/
  shared/                  Cross-context code with no chrome.* side effects
    types/                 Actions, targets, results, errors, messages
    constants/             Timeouts, limits, ids
    logging/               Structured logger
    util/                  timeout, ids, url helpers
  browser/                 Browser Controller (Milestone 1)
    tabs/TabManager.ts
    navigation/NavigationController.ts
    dom/DOMInspector.ts, ElementLocator.ts, accessibility.ts   (content side)
    interaction/ClickController.ts, TypingController.ts,
                ScrollController.ts, FormController.ts           (content side)
    observation/PageStateObserver.ts                             (content side)
    screenshots/ScreenshotController.ts
    verification/BrowserActionVerifier.ts
    content-bridge/ContentBridge.ts   (background → content RPC + injection)
    frames/FrameReader.ts, frameRefs.ts  (M4.3: read embedded frames, f<id>:e<n> refs)
    BrowserController.ts              (facade: executeAction)
  security/
    policy/SecurityPolicy.ts          (risk classification, domain rules)
    permissions/HostPermissionManager.ts (side-panel site access: check, request, list, revoke)
    approval/ApprovalManager.ts
    audit/AuditLog.ts
  storage/
    indexeddb/db.ts                   (tiny promise wrapper, no deps)
    settings/SettingsStore.ts         (chrome.storage.local)
  agent/             interpreter, planner, selector, context, tools, verifier, recovery, orchestrator, providers
  vision/      (M4)  marks (set-of-marks planning), annotate (OffscreenCanvas), PageVisualizer (masked capture), points + PointProbe (click_at preview and pixel verification), LookStore (M4.4: last screenshot shown to the model, memory only); OcrProvider interface
  qa/visual/         layout measurements, browser settings, masked screenshots and approved pictures (docs/QA-VISUAL.md)
  workflows/   (M5)  schema (validation), WorkflowDefinitionRepository (versions), checkpoints + WorkflowRunRepository (intent/outcome ledger), inputs (input checks, templates), WorkflowRunner (engine)
  projects/          profiles, page-to-project scope, reviewed run plans, guard asked by BrowserController (PROJECTS.md)
  capabilities/      registered features, goal reading and their runs over an approved project run (RUN-PANEL.md)
  integrations/google-sheets   GoogleAuth (token strategies), SheetsClient, GoogleSheetTable
  integrations/google-drive    DriveClient (drive.file: account, app-property search, folder, multipart upload)
  integrations/table           TableSource abstraction, CSV, A1 notation, header detection, local tables
  jobs/                        TableJobRunner (row-by-row jobs), row selection, output planning
  recovery/                    ItemRun: per-item intent/outcome records, reconciliation and leases (docs/ITEM-RUNS.md)
  scheduling/                  ReadScheduler: bounded page reads, tab leases, batched table rows (docs/READ-SCHEDULING.md)
  business/                    Business record schema, validation, derived field status, identity comparison (pure, docs/BUSINESS-RECORDS.md)
  research/    (M6)  SessionRegistry, ResearchRepository, ResearchProjects, ResearchOrchestrator, delegation parser, AssignmentDispatcher,
                     adapters/ (ApiAdapter, ManualAdapter, SessionGate), report (assembly), ReportPublisher (Drive),
                     data model (docs/RESEARCH.md)
  ui/                React components, hooks, pages for the side panel
```

Rule: `src/browser/dom`, `interaction`, `observation` run **only in the content
script** (they use `document`). `src/browser/tabs`, `navigation`, `screenshots`,
`content-bridge` run **only in the background** (they use `chrome.tabs`). The
facade and verifier are context-neutral and tested with injected fakes.

## 5. Core contracts

### 5.1 Actions

```ts
executeAction({ type: 'click', tabId, target: { role: 'button', name: 'Contact info' } })
```

`BrowserAction` is a discriminated union (`src/shared/types/actions.ts`):
`navigate | back | forward | reload | openTab | closeTab | switchTab | listTabs |
snapshot | click | type | pressKey | scroll | select | check | extractText |
waitFor | screenshot`.

### 5.2 Targets

```ts
interface ElementTarget {
  ref?: string;            // from a previous snapshot (fastest, most precise)
  role?: string;           // ARIA role (explicit or implicit)
  name?: string;           // accessible name
  text?: string;           // visible text content
  label?: string;          // associated <label>
  placeholder?: string;
  selector?: string;       // CSS selector (escape hatch)
  exact?: boolean;         // exact vs. case-insensitive substring match
  nth?: number;            // explicit disambiguation among equal candidates
}
```

#### Ref lifecycle (#144)

A ref is issued by the content script of one document and records what it
named: role, accessible name, tag, link address, input type, placeholder,
sensitivity, where it sits (ancestor tags and roles, its form, the dialog or
landmark around it), the snapshot generation (`PageSnapshot.generation`) and
the page address. The page address ignores an in-page anchor (`#section`)
but keeps a hash route (`#/inbox/2`). `ElementLocator` resolves a ref only
through that record:

| The ref's element now | Result |
| --- | --- |
| the same node, attached, still the same control (a name that differs only in numbers, or a field's rotating placeholder, is the same) | that element |
| detached, or the node now shows another control, on the same page | the one visible control with the same record that appeared since the page was last read (`ResolvedElement.reboundFrom` names the old ref); otherwise `STALE_REF` (`details.reason`: `detached` or `changed`) |
| issued before the page address changed (single-page navigation, hash route) | `STALE_REF` (`navigated`), even if the element is still attached |
| issued by another document or content-script instance | `STALE_REF` (`unknown`) |

Re-binding never picks a control the model was already shown under its own
ref (another row's "Delete"), never guesses between several matches, and
never re-binds a control without a name or address. It happens only when the
controller resolves the target, before policy and approval judge it: the
controller then pins the resolved ref with `noRebind`, so the element that is
acted on, and the one approval revalidation checks, is exactly the one that
was judged.

After `STALE_REF` nothing happened: the agent reads the page again and the
model chooses again, at most `maxStaleRefreshesPerStep` (3) times per step,
without counting a replan; then the user is asked to let the page settle, in
words without element references. Read-only tasks read the whole page with
`extract_text`; a ref is used only to reach text inside an embedded frame.

### 5.3 Results

Every action returns an `ActionResult` — never throws across a context boundary:

```ts
interface ActionResult<T = unknown> {
  success: boolean;            // the action was performed without error
  action: BrowserAction;
  target?: ResolvedElement;    // what was actually acted on
  result?: T;                  // action-specific payload
  verification: Verification;  // what we could observe afterwards
  error?: ActionError;         // code + message + retryable + details
  timestamp: number;
  durationMs: number;
}
```

`success` and `verification` are separate on purpose: a click can succeed with
`verification.status = 'no_observable_change'`. Upstream code (M2 recovery)
must treat that as *uncertain* and must **not** blindly retry non-idempotent
actions.

What counts as proof (#540, measured in [AGENT-BENCHMARK.md](AGENT-BENCHMARK.md)):

* **Only usable controls.** A control that is `inert`, behind an open modal
  dialog, off the page, or that a click does not reach is refused with
  `TARGET_NOT_INTERACTABLE` (`dom/reachability.ts`, `interaction/actionability.ts`).
  One exception: a native `<select>` off the page, which styled lists use.
* **The page's own activity proves nothing.** After a reading the page is
  watched for at most 5 s (`observation/ActivityWatch.ts`). Places that change by
  themselves are counted in `ownChanges`, not as the effect of a click. A page
  acted on sooner can still pass off one tick of a slow clock as an effect.
* **Entered values are read again after 150 ms**, so a value the page takes back
  is `failed`. A later change is not seen.
* **Web components.** Names, text, selectors, waits, keys and the
  human-verification check reach into open shadow roots (`dom/deepDom.ts`).
  Closed ones are not read.
* **Equal controls.** Controls with the same role and name carry `near`: the row
  or card that holds only this one. It is page text, so it is untrusted data in
  the prompt.

Error codes: `TARGET_NOT_FOUND`, `AMBIGUOUS_TARGET`, `TARGET_NOT_INTERACTABLE`,
`TARGET_OCCLUDED`, `TIMEOUT`, `NAVIGATION_FAILED`, `RESTRICTED_PAGE`,
`PERMISSION_REQUIRED`, `POLICY_BLOCKED`, `APPROVAL_REJECTED`,
`CONTENT_SCRIPT_UNAVAILABLE`, `INVALID_ACTION`, `TAB_NOT_FOUND`, `INTERNAL`.

### 5.4 Execution pipeline (background)

```
validate → resolve tab → policy.classify(action, pageContext)
   ├─ blocked          → POLICY_BLOCKED (audited)
   ├─ needs permission → PERMISSION_REQUIRED (UI asks user; user gesture needed)
   └─ sensitive        → ApprovalManager.request() ── rejected → APPROVAL_REJECTED
→ execute with explicit timeout → verify → audit → emit timeline event → return
```

For element actions, classification needs the resolved element (e.g. a button
named "Delete account"), so the pipeline first calls `content.resolve(target)`
(read-only), classifies, then calls `content.perform(ref)`.

### 5.5 Messaging

* Side panel → background: `chrome.runtime.sendMessage(UiRequest)`; response is
  `{ ok: true, data } | { ok: false, error }`.
* Background → side panel: events over the `"bia-events"` port
  (`timeline`, `approval-requested`, `approval-resolved`, `status`).
* Background → content: `chrome.tabs.sendMessage(tabId, ContentRequest, { frameId })`.
  Frame 0 is the top document. Embedded frames (M4 phase 4.3) are reached
  by their frame id, which `FrameReader` ties to the `<iframe>` element with
  a token handshake ([VISION.md](VISION.md) §5).

All messages are discriminated unions in `src/shared/types/messages.ts`.

### Run records and verified outcomes (CORE-01, #337)

`src/shared/types/evidence.ts` defines one record for a piece of project work: a
run, its steps, every attempt, the evidence observed, the checks (expected and
actual) and the statements a report may make. The rules are in
`src/agent/evidence`:

* `validate.ts` reads a record from untrusted JSON or refuses it: unknown
  versions and fields, evidence that is not in the record, a second project, and
  "verified" without passed required checks.
* `status.ts` holds the transition table and `moveStep`, the only way a step
  should change status.
* `fromResults.ts` turns a controller `ActionResult`, or an older task, into
  attempts and evidence.
* `exportRun.ts` is the allowlist of what may leave the computer.

| Status | Meaning | May become |
|---|---|---|
| queued | Not started | running, blocked, cancelled |
| running | An attempt is under way | any status except queued |
| blocked | Waits for a person, a permission or a provider | running, failed, partial, cancelled |
| executed | Every action ran; the result was **not checked** | verified, partial, failed, running |
| partial | Some required work is verified, some is not | running, blocked, cancelled |
| failed | Did not reach its result | running, cancelled |
| uncertain | An external action may or may not have happened | verified, failed |
| cancelled, verified | Final | — |

* **Executed is not verified.** A step is verified only when each required check
  passed with evidence observed in that step after its last attempt began. A
  model's judgement is recorded but never satisfies a required check.
* **Uncertain is never repeated.** Only later evidence settles it, as verified or
  as failed. A run with an uncertain step cannot be called cancelled, failed or
  verified.
* **Repeating:** a step that is not safe to repeat gets another attempt only when
  the last one was refused before dispatch (`NOT_PERFORMED`).
* **Statements** are `observed` (needs evidence), `heuristic` (evidence plus the
  rule and its version) or `recommendation` (names the statements behind it).

Nothing writes these records yet. Storage, resuming and the panel are #344, #345
and #370.

## 6. Agent intelligence (Milestone 2)

```
User instruction (trusted)
  → TaskInterpreter   LLM tool call submit_task → TaskSpec {goal, inputs, constraints, successCriteria}
  → TaskPlanner       LLM tool call submit_plan → Plan (subgoal | condition | loop | ask_user), validated
  → [assisted/supervised] user approves the plan
  → ExecutionOrchestrator, per step:
       snapshot (observation, not counted as an action)
       ContextManager.renderContext()   goal, plan, step, notes, history; page data in an untrusted block
       ActionSelector                   one LLM tool call → AgentDecision
       BrowserController.executeAction  policy → approval → act → verify → audit (unchanged from M1)
       RecoverySupervisor (M8)          classify → retry (idempotent only) | bounded replan | ask the user;
                                        vets proposals: no repeat of an action with an unknown outcome
       ResultVerifier                   checks a step_done claim against the step's action results
       checkpoint (TaskRecord in IndexedDB, before and after every action)
  → Summary          LLM text from the action log; falls back to counted facts
```

Code: `src/agent/` (`providers/`, `interpreter/`, `planner/`, `selector/`,
`context/`, `tools/`, `verification/`, `recovery/`, `orchestrator/`,
`prompts.ts`, `llm.ts`).

### Decisions

**Stateless decisions instead of one long chat.** Each decision is a fresh
two-message request: system prompt plus a rendered context (goal, plan,
current step, the last 14 history lines, the current page). *Alternatives*: a
growing chat transcript (simpler, but token cost grows without bound, old page
states confuse the model, and injected text persists); a summarising memory
(more moving parts). *Chosen* because the state that matters lives in the
`TaskRecord`, so any decision can be reproduced after a restart.

**Tools, not free text.** The model can only answer by calling a tool
(`tool_choice: required`). Each call is validated (`parseDecision`): refs must
come from the current snapshot (`e12`), values are type- and length-checked,
and the tool must be offered for the step kind. Condition steps get read-only
tools only. Invalid calls are returned to the model as a tool error (up to two
corrections), then the task pauses with `MODEL_ERROR`.

**Verification outside the model.** `step_done` is accepted only if the
evidence isn't contradicted by what the browser observed: the last action must
not have failed, and a side-effect action with no observable change needs a
follow-up look at the page. If the model insists without new actions, the step
is accepted but logged as UNVERIFIED, and the summary prompt forbids claiming
unverified outcomes.

**Recovery aware of idempotency.** Only idempotent actions (`isIdempotent`:
reads, navigate, scroll, select, check, type with clear and no Enter) are
retried automatically (max 2). Targeting errors go back to the model with a
note and a fresh snapshot. Permission problems, rejected approvals and four
consecutive failures go to the user. A non-idempotent action that "worked" but
showed no change is never repeated blindly. Since Milestone 8 the rules are a
deterministic failure taxonomy with bounded replanning, and a non-idempotent
action whose outcome is unknown is never repeated without the user; see
[RECOVERY.md](RECOVERY.md).

**Interruptions.** Before every action the task stores `inFlight`. When the
service worker starts, `recover()` turns every active task into *paused*. It
never restarts one by itself. On Resume, an idempotent in-flight action is
safe to repeat. A non-idempotent one (a click, Enter) produces an
`uncertain_resume` prompt: the user checks the page and confirms, and the model
is told the outcome is unknown and must look before acting. A keep-alive ping
(`chrome.runtime.getPlatformInfo` every 20 s) keeps the worker alive during
long model calls.

**Budgets.** Per-step decision budget (default 25), after which the agent asks
the user, and a per-task action budget (default 80), after which the task
pauses. Both are configurable in Settings. Loops are capped at 500 items, and
one task runs at a time.

**Provider.** `OpenAICompatibleProvider` talks to any `/chat/completions`
endpoint with tool calling (OpenAI, OpenRouter, Ollama, LM Studio, vLLM,
compatible gateways). It has timeouts, cancellation, and retries on
408/409/425/429/5xx with `Retry-After`. Configuration and the API key live in
`chrome.storage.local` (`ProviderStore`). The key never leaves the background
worker except in the `Authorization` header to the configured origin. The UI
only sees a hint (`••••1234`). Saving the provider requests host permission
for its origin, from the click gesture.

**Prompt-injection boundary.** See [SECURITY.md](SECURITY.md#prompt-injection-defences).

## 6b. Tables and row jobs (Milestone 3)

```
TableSource (GoogleSheetTable | LocalTable)
  ← TableJobRunner
      create: read table → validate mapping → select rows (status, dedupe, range)
      agent mode: ExecutionOrchestrator.prepareTemplate() once → plan approval
      per row:  re-read row → status "processing" → startPrepared(task with row values)
                (manual mode → open page, wait for typed values;
                 LinkedIn row → never opened: show a link the user clicks, wait for typed values)
      on task end: read row → plan outputs (no overwrite) → write → read back → status
```

### Decisions

**One plan for all rows.** The instruction is a template (`{{company}}`). It
is interpreted and planned once, approved once, and each row runs as an
ordinary orchestrator task with that plan and the row's values as variables.
*Alternatives*: plan every row (costs N extra model calls, gives N plans to
approve, and outcomes vary between rows); one long task with a loop over rows
(a single failure or question blocks everything, and checkpoints get coarse).
Row values never enter the trusted part of the prompt: the goal keeps its
placeholders, and the values are shown in the untrusted `VALUES` block. Text
in a sheet can come from web pages, so it is treated as data.

**Two places record progress.** The job record in IndexedDB is the local
checkpoint, and the status column in the table records progress where the
user can see it. A later run skips rows marked `done…`, `needs review…` or
`skipped…`. `error…`, `stopped` and empty statuses are retried. Each row is
re-read before it starts, so edits made during a job are respected.

**Writes are verified and conservative.** Output cells that hold a different
value are kept unless "Replace existing values" is on. A cell that already
holds the same value counts as written, so a write repeated after a crash is
harmless. Each write is read back before the row is marked done. Values are
written with `valueInputOption=RAW`, so page text is never evaluated as a
formula.

**Recovery.** When the worker restarts, active jobs become paused. On Resume,
the runner settles with the row task's real state: a task that already
completed gets its outputs written, a paused one resumes (uncertain actions
ask the user, as in M2), and a failed one marks the row as an error. Three
failed rows in a row pause the job.

**Google sign-in: two strategies behind one interface.**
* `ChromeIdentityStrategy` uses `chrome.identity.getAuthToken`. Chrome manages
  the account and refreshes tokens. It needs an OAuth client of type "Chrome
  extension", tied to the extension ID, injected into the manifest at build
  time from `BIA_GOOGLE_CLIENT_ID`. It works in Google Chrome only.
* `WebAuthFlowStrategy` uses `chrome.identity.launchWebAuthFlow` with the
  implicit flow and a "Web application" client ID entered in Settings. It
  works in every Chromium browser and needs no build-time configuration. Tokens
  last about an hour and are renewed silently (`prompt=none`) while the
  Google session lasts. It checks a random `state` value against CSRF.

*Recommendation*: use the Chrome strategy for a published build (best UX)
and the web flow for development and other browsers. No secret is involved
either way: client IDs are public, and the implicit flow has no client
secret. Scopes are incremental: `spreadsheets` to read and write sheets, and
`drive.metadata.readonly` only when the user browses their files. Pasting a
link needs only the first. `identity` and the Google API hosts are optional
permissions, requested when the user clicks "Connect Google".

## 7. Persistence

| Data | Store | Notes |
|---|---|---|
| Settings (mode, domain rules, consent, agent limits) | `chrome.storage.local` | Small, read on every action |
| Provider config and API key | `chrome.storage.local` | Key never returned to the UI |
| Audit log | IndexedDB `audit` | Append-only, capped |
| Tasks (spec, plan, variables, progress, in-flight action, log) | IndexedDB `tasks` | One record per task, saved around every action; log capped at 300 entries |
| Table jobs (config, plan, queue, per-row state, log) | IndexedDB `jobs` (DB v2) | Saved after every row transition |
| Local tables (CSV imports) | IndexedDB `tables` (DB v2) | Up to 5 000 rows × 52 columns |
| Google access token | `chrome.storage.session` | Memory only; cleared when the browser closes |
| Google web client ID | `chrome.storage.local` | Public identifier, not a secret |
| Research sessions (M6) | `chrome.storage.local` `research.sessions` | API keys in a separate `research.apiKeys` entry, never returned to the UI |
| Research projects, runs, assignments, responses, artifacts (M6) | IndexedDB `research*` stores (DB v3) | Child stores indexed by `projectId`; deleting a project deletes everything under it |
| Projects and run plans (#344) | Own IndexedDB database `browser-intelligence-agent-projects` v1 (`profiles`, `plans`, `meta`) | Local only; no credentials; deleting a project deletes its plans |
| Workflows (M5) | IndexedDB `workflows` (definitions, `id@version`); runs and step checkpoints in `checkpoints` (`run:<id>`, `<id>:<seq>`) | Published versions are immutable; checkpoints are append-only |

Resume rule: a step whose last checkpoint is `started` but not `completed` is
**uncertain**. Idempotent steps (read, navigate, snapshot) may be re-run;
non-idempotent steps (type+submit, cell write) require verification of the
target state or user confirmation before re-running.

## 8. Chrome platform limitations (and mitigations)

| Limitation | Impact | Mitigation |
|---|---|---|
| MV3 service worker is killed after ~30 s idle / 5 min per event | Long tasks lose in-memory state | Persist every step; open side-panel port keeps worker alive while UI is open; resume from checkpoints |
| No OS-level mouse/keyboard | Cannot interact outside the page, with native dialogs, file pickers | Out of scope; future native-messaging companion kept separate |
| Synthetic events are `isTrusted: false` and carry no user activation | Some sites ignore them; popups are blocked; pages the agent navigates from get flagged by Chrome's history-manipulation intervention | Optional CDP (`debugger`) fallback in M4 |
| `chrome.tabs.goBack/goForward` skip history entries of pages that never received user activation (found in e2e testing) | "Back" could jump several pages, e.g. to `about:blank` | `back`/`forward` run `history.go(±1)` in the page when it can be scripted, and fall back to `tabs.goBack` otherwise |
| Cannot script `chrome://`, Chrome Web Store, other extensions, `file://` (by default) | Actions fail there | Detect and return `RESTRICTED_PAGE` |
| Host permission needed per origin for scripting | Agent cannot touch unvisited sites silently | `optional_host_permissions`; user grants per-origin (or all sites) from the panel; requires a user gesture |
| `activeTab` grant is revoked on cross-origin navigation | Can't rely on it for multi-site tasks | Use granted host permissions |
| `captureVisibleTab` only captures the visible viewport of a window's active tab, is rate-limited (~2/s) and needs `<all_urls>` or `activeTab`: a per-site host grant is **not** enough (verified) | Screenshots fail with only per-site access | "All sites" requests `<all_urls>`; otherwise the user clicks the toolbar icon (activeTab). Clear `PERMISSION_REQUIRED` error; captures are serialised and throttled |
| Cross-origin iframes need separate injection (`allFrames`, per-origin permission) | Embedded widgets invisible to DOM layer | M4.3: frames whose site is granted are read, with `f<id>:e<n>` refs; others are listed with the reason, offered for access in the panel, and masked in screenshots |
| Closed shadow roots are inaccessible | Some components opaque | Open shadow roots traversed; vision fallback for closed |
| Google Sheets UI is a canvas | DOM automation of the Sheets UI is unreliable | Use the Sheets REST API via `chrome.identity` OAuth (M3), not the UI |
| `chrome.identity.getAuthToken` works only in Chrome with a registered OAuth client tied to the extension ID | Dev setup friction | Document a stable `key` for the dev build; fall back to `launchWebAuthFlow` |


## 9. Current runtime composition (M6)

```mermaid
flowchart TD
 UI[Side panel] --> R[Background router]
 R --> A[ExecutionOrchestrator]
 R --> J[TableJobRunner]
 R --> Q[ResearchOrchestrator]
 J --> A
 A --> B[BrowserController]
 B --> P[Policy and approval]
 P --> C[ContentBridge and browser APIs]
 Q --> D[AssignmentDispatcher]
 D --> E[API or manual adapter]
 Q --> F[ReportPublisher]
 F --> G[DriveClient]
 A --> S[(IndexedDB)]
 J --> S
 Q --> S
```

Ownership: extension/background/index.ts composes services; src/background routes requests; src/browser owns browser operations; src/security owns policy; src/agent owns task execution; src/jobs owns row jobs; src/research owns research lifecycle; src/integrations owns external service clients; src/storage owns persistence. UI must not bypass background authority.

### Action and approval sequence
```mermaid
sequenceDiagram
 participant A as Agent or UI
 participant B as BrowserController
 participant P as Policy and approval
 participant C as Browser/content layer
 A->>B: Request action
 B->>P: Classify target and origin
 alt Blocked or rejected
 P-->>B: Deny
 else Permitted
 P-->>B: Permit
 B->>C: Execute
 C-->>B: Observations
 end
 B-->>A: Structured result and verification
```

### Recovery and persistence
```mermaid
flowchart LR
 A[Persist checkpoint] --> B[Attempt operation]
 B --> C{Outcome known?}
 C -->|Yes| D[Persist result]
 C -->|No| E[Uncertain state]
 E --> F[Reconcile or ask user]
 F --> D
```

This is the governing recovery model, not a claim that every path has been verified. Research recovery marks interrupted sends uncertain; agent recovery pauses tasks. Pending approvals are volatile and must not become implicit consent. Workflow runs (M5) reuse these boundaries: an interrupted non-idempotent step becomes uncertain and waits for a person. See [AI architecture](AI-ARCHITECTURE.md), [research architecture](RESEARCH-ARCHITECTURE.md), [security](SECURITY.md) and [ADRs](ARCHITECTURE-DECISIONS.md).
