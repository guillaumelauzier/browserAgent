# Roadmap

Each milestone ends with: tests green, extension builds, docs updated,
outstanding issues listed here.

## Milestone 0 — Architecture ✅

* Repository assessed (empty), project initialised (Vite, React, TS strict,
  Vitest, Playwright).
* `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `docs/DEVELOPMENT.md`.
* Interface definitions for later milestones (`src/agent`, `src/vision`,
  `src/workflows`, `src/integrations/google-sheets`).

## Milestone 1 — Working Chrome extension ✅

Delivered:

* Manifest V3 with minimum permissions (`sidePanel`, `tabs`, `scripting`,
  `storage`, `activeTab`; per-origin `optional_host_permissions`).
* Background service worker with a typed message router and event port.
* `BrowserController.executeAction()` facade with explicit timeouts, structured
  `ActionResult`s and post-action verification for every action.
* Tab management (list/open/close/switch), navigation (go/back/forward/reload
  with load-completion waits).
* DOM inspection: interactive-element snapshot with roles, accessible names,
  visibility and stable per-document refs; page text extraction.
* Element locator with scoring and explicit ambiguity refusal.
* Click, type (React/Vue-safe), key press, scroll, select, checkbox, wait-for.
* Page state observer (mutations, URL changes, focus) used for verification.
* Screenshot capture of the visible tab.
* Security baseline: domain allow/block rules, sensitive-action classification,
  approval queue, password-field typing block, audit log in IndexedDB.
* Side panel: manual control console, element inspector, timeline, approval
  bar, settings (mode, domain rules, privacy consent), permission grant flow.
* Unit, integration and Playwright end-to-end tests (real extension in Chromium).

Test status at the end of M1: 126 unit/integration tests and 13 Playwright
e2e tests pass. The e2e tests load the real extension into Chromium. Typecheck
and production build are clean.

Problems found and fixed through real-browser testing:

* `<button>` without `type` defaults to `submit`. Every plain button was
  wrongly flagged as "submits a form". Now this applies only inside a `<form>`.
* `chrome.tabs.goBack` skips entries for pages with no user activation (Chrome's
  history-manipulation intervention), so Back jumped to `about:blank`. Back and
  forward now use in-page `history.go(±1)`.
* Clicking a button moves focus to it, which counted as proof the click worked.
  Focus on the target now counts only for editable fields.
* Screenshots need `<all_urls>` or `activeTab`. "All sites" now requests
  `<all_urls>`.

Outstanding / known gaps (carried forward):

* Main frame only. Iframes are listed as opaque in snapshots.
* Synthetic events only, with no CDP trusted-input fallback yet. They carry no
  user activation, so sites that require it (popups, some file and clipboard
  flows) will not respond.
* No agent yet: actions are issued manually from the panel (M2).
* Screenshots capture the visible viewport only, and need all-sites access or
  an icon click.
* Pending approvals live in memory. If the service worker is terminated
  mid-approval, the action is dropped (never executed). M2 persists task state.
* Sensitive-action detection is keyword- and structure-based (English labels).
  M2 adds model-assisted classification on top, never replacing the rules.
* The side panel tracks the active tab of its window. Explicit multi-tab
  targeting from the UI arrives with M5 orchestration.

## Milestone 2 — Agent intelligence

* `ModelProvider` (OpenAI-compatible chat + tool calling, streaming optional),
  provider settings UI, explicit consent gate before first external call.
* `TaskInterpreter` → `TaskSpec`; `TaskPlanner` → `Plan` with conditional and
  loop steps; `ActionSelector` using a compact page snapshot as tool context.
* `ExecutionOrchestrator` with pause/resume/stop, step checkpoints in IndexedDB,
  resume after service-worker restart.
* `ResultVerifier` + `ErrorRecoveryManager` (retry policy aware of idempotency,
  re-snapshot, replan, escalate to user).
* `HumanApprovalManager` integrated with execution modes (assisted /
  supervised / autonomous).
* Chat UI and task history.
* Prompt-injection test corpus (pages that try to instruct the agent).

## Milestone 3 — Google Sheets

* OAuth via `chrome.identity` (`spreadsheets` + `drive.metadata.readonly`
  scopes, requested incrementally).
* Spreadsheet/worksheet picker, header detection, column → variable mapping UI.
* Row iteration with processed-row tracking (Status column + local checkpoint),
  single-cell and batch updates (`values:batchUpdate`) that never overwrite
  non-empty cells unless configured.
* Duplicate detection, resume after interruption.
* CSV import/export as a local alternative.
* LinkedIn rows: open profile, pause, user supplies values manually.

## Milestone 4 — Visual intelligence

* `VisionProvider` (OpenAI-compatible multimodal), consent-gated.
* Screenshot → annotated element set (set-of-marks overlay using DOM boxes).
* OCR provider interface (model-based by default; optional local engine).
* DOM → vision fallback in `ElementLocator` resolution; coordinate clicks via
  optional CDP strategy.
* Frame-aware targeting for same-origin and permitted cross-origin iframes.

## Milestone 5 — Advanced workflows

* Workflow definitions (id, inputs, steps, conditions, retry rules, checkpoints,
  completion criteria), template library, editor.
* Multi-tab orchestration, per-domain permission profiles, configurable
  autonomy budgets (max actions, max pages, time limits).
* Workflow run history and export.

## Technical risks

| Risk | Likelihood | Mitigation |
|---|---|---|
| Service-worker termination mid-task | High | Checkpoint every step; keep-alive via open port; idempotency-aware resume |
| Sites ignoring synthetic events | Medium | Verification detects "no change"; CDP fallback (M4) |
| LLM picks wrong element / hallucinates success | High | Refs from snapshots only, ambiguity refusal, verifier-backed summaries |
| Prompt injection from page content | High | Content delimited as data; policy enforced outside the model; sensitive actions need approval |
| Google OAuth client tied to extension ID | Medium | Pinned dev key; documented setup |
| Large DOMs blow model context | High | Compact snapshots: interactive elements only, viewport-first, text truncated |
| Chrome API changes (side panel, MV3) | Low | Thin wrappers around chrome.* APIs |
