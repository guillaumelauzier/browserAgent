# Development

## Prerequisites

* Node.js 22+ and npm 10+
* Chrome or Chromium 116+

## Setup

```bash
npm install
```

## Build and load the extension

```bash
npm run build
```

This typechecks, then builds `dist/`:

```
dist/
  manifest.json        generated from extension/manifest.json (version from package.json)
  background.js        service worker (ES module)
  content.js           content script (IIFE; injected on demand)
  sidepanel/index.html side panel UI
  assets/              hashed JS/CSS chunks
  icons/
```

Load it in Chrome:

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the `dist/` folder.
3. Pin the extension and click its icon: the side panel opens.
4. Visit any website. The panel shows **Access needed for <site>**. Click
   **Allow on <site>** (or **All sites**, which also enables screenshots).

`npm run dev` builds both bundles (the extension and the content script,
`content.js`) and rebuilds each on change (`scripts/dev.mjs`). After a rebuild,
click the reload icon on `chrome://extensions`. Settings → Diagnostics shows
the commit the loaded build came from.

## Using the agent (Milestone 2)

1. **Settings → Model provider**: pick a preset or enter any OpenAI-compatible
   base URL (it must support tool calling), the model name, and an API key if
   the provider needs one. **Save** asks Chrome for access to the provider's
   host. **Test connection** sends a one-line request.
   * Local servers that check the request origin must allow the extension,
     e.g. start Ollama with `OLLAMA_ORIGINS=chrome-extension://*`.
2. **Agent**: turn on consent (page text goes to your provider), type a goal
   and press **Start task** (or Ctrl/⌘+Enter). The task runs on the active tab.
3. In *assisted* and *supervised* mode, review the plan and press **Approve
   plan & start**. Sensitive actions still show the approval bar in every mode.
4. Use **Pause**, **Resume** or **Stop** at any time. Questions from the agent
   appear in the task card. **History** lists past tasks and the audit log.

If the browser restarts the background worker mid-task, the task is shown as
paused. Resume it. If an action with side effects was in progress, you are
asked to check the page first.

## Using vision (Milestone 4)

1. Settings → Model provider: tick **Model accepts images** (only for a model
   with image input).
2. Settings → Privacy: turn on **Send screenshots to the model provider**.
3. Allow access to all sites (Chrome only captures tabs then), or click the
   extension icon on the tab first.

The agent then calls `look_at_page` when the element list isn't enough. Each
look is logged in the task; sensitive fields are blacked out. For targets
with no element (a canvas), it may then call `click_at` with a point on that
screenshot: the approval bar shows a zoomed preview with a crosshair, and
nothing is clicked until you approve. When the proof of a step is only
visible in the image, the model may say so (`from_screenshot`). That entry
gets a **Visual check** badge, because it is the model's reading and not a
page check. **Show what the model saw**, under the last screenshot entry,
displays the image it received. It is kept in memory only. The end-to-end
test `tests/e2e/vision.spec.ts` loads a copy of the e2e build with access to
all sites, because the normal e2e build holds a per-site grant only.

The mock server also listens on `127.0.0.2:4173`. The e2e build holds no
permission for that origin, so `tests/e2e/frames.spec.ts` can test a frame
from a site the user hasn't allowed. On systems where `127.0.0.2` can't be
bound, the server logs a warning and that test fails.

## Using research (Milestone 6)

1. **Settings → Research sessions.** Add one coordinator and one or more
   researchers. For each, choose *Official API* (base URL, model and key,
   then tick "Allow sending research prompts") or *Manual relay* (the
   conversation URL that you will paste into).
2. **Research → New project.** Enter the question, pick the sessions, rounds
   and budget, then **Start research**.
3. **Each round.** Review the coordinator's requests (skip or reword them),
   then **Approve & send**. For manual sessions, use **Copy prompt**, paste it
   into the conversation, and **Paste answer** with the reply.
4. **The report.** Copy it, use **Download .md**, or **Publish to Google
   Drive…** (needs the Google setup below, with the Drive API enabled and the
   `drive.file` scope on the consent screen). Check the account, file and
   folder in the confirmation before pressing **Publish**.

The end-to-end tests use the mock model server in `tests/e2e/server.mjs`.
Its research scenario plays the coordinator and the researchers, so no real
platform is contacted.

## Using tables (Milestone 3)

**Google setup (once).** Choose one:

* *Web client (any Chromium browser).* In Google Cloud, enable the Google
  Sheets API (and the Drive API to browse files), create an OAuth client of
  type **Web application**, and add the redirect URI shown in **Settings →
  Google account**, which is `https://<extension-id>.chromiumapp.org/`. Paste
  the client ID there.
* *Chrome client (Google Chrome).* Create an OAuth client of type **Chrome
  extension** for your extension ID, then build with
  `BIA_GOOGLE_CLIENT_ID=<id> npm run build`.

The redirect URI and Chrome client depend on the extension ID. For an
unpacked build, keep the `dist/` path stable, or add a `key` to the manifest.

**Running a job.** Open **Data**, connect Google and paste a sheet link (or
import a CSV), then pick the worksheet. Mark columns as *Input* or *Output*,
choose the status, URL and duplicate columns, and click **Preview**, then
**Start job**:

* *AI agent*: write one instruction using `{{variables}}`. Outputs are filled
  from values the agent remembers under the output variable names. Approve the
  plan once (assisted and supervised modes).
* *Manual review*: each row's page opens, and you type the values.

Use **Pause**, **Resume** or **Stop** in the job card. **Export** on a local
table downloads it as CSV.

## Using Milestone 1

* **Browser → Control**: navigate, go back or forward, reload, open tabs, and run any
  page action (click, type, press key, scroll, select, check, read text, wait
  for text, inspect, screenshot). Targets are semantic: role, accessible name,
  text, label, placeholder, CSS selector, or a `ref` from the Inspector.
* **Browser → Inspector**: lists the page's interactive elements with roles, names and
  refs. Use **Click**, or **Use as target**, to act on one of them.
* **Browser → Timeline**: live list of every action with risk and verification evidence.
* **History**: agent tasks, and the persistent IndexedDB audit log (typed text redacted).
* **Settings**: execution mode, domain allow and block lists, granted sites,
  privacy consent.

Sensitive actions (submit, send, delete, buy, and so on) open an approval bar
at the bottom of the panel.

## Tests

```bash
npm test              # unit + integration (Vitest, jsdom, fake-indexeddb)
npm run typecheck
npx playwright install chromium # first install and after Playwright version changes
npm run test:e2e      # builds dist-e2e/ and runs Playwright against real Chromium
```

* `tests/unit`: pure logic and the DOM layer in jsdom. `tests/setup.ts`
  gives elements a non-zero layout box, because jsdom has no layout engine.
* `tests/integration`: `BrowserController` pipeline with fakes, the
  IndexedDB audit log, navigation, the content bridge and screenshots, and
  the `ExecutionOrchestrator` driven by a scripted model
  (`orchestrator.test.ts`).
* `tests/unit/agent-*`: tool parsing, plan validation, context rendering,
  verifier, recovery, provider (fake `fetch`) and provider store.
* `tests/unit/{table,job-rows,google}.test.ts` and `tests/integration/table-jobs.test.ts`:
  CSV, A1 notation, headers, row selection, Google auth and the Sheets client
  (fake `fetch`), and table jobs against a real orchestrator with a scripted model.
* `tests/e2e`: loads the real unpacked extension into Chromium and drives it
  through the real message path (panel → service worker → content script)
  against local fixture pages served by `tests/e2e/server.mjs`. The same
  server mocks an OpenAI-compatible `/v1/chat/completions` endpoint, with
  scenarios chosen by a keyword in the instruction (`COUNTER`, `INJECTION`,
  `SLOW`, `SHEETROW`), so agent tests are deterministic and need no API key.
  It also mocks the Sheets and Drive APIs under `/mock-google/` (state set with
  `POST /mock-google/reset`). In the `e2e` build mode, the extension uses a
  fixed test token and these mock endpoints. That code is removed from
  production builds.
  * The `e2e` build mode adds `host_permissions` for `127.0.0.1` and
    `localhost`. Optional permissions need a user gesture and a browser
    prompt, which automated tests cannot provide.
  * Playwright must match the browser that is installed. This repo pins
    `@playwright/test` to an exact version for that reason. The E2E global
    setup checks the pinned Chromium executable once before the test bodies
    run. A missing executable is a setup failure: install Chromium and rerun;
    do not interpret the failure as evidence about extension behavior.

### Verified manually (not automated)

* With `<all_urls>` granted, `screenshot` returns a PNG data URL (checked by
  loading a copy of `dist-e2e` with `host_permissions: ["<all_urls>"]`). The
  automated test covers the per-site-grant path, which correctly returns
  `PERMISSION_REQUIRED`.

## Conventions

* Strict TypeScript: `noUncheckedIndexedAccess`, `verbatimModuleSyntax`.
* No `chrome.*` calls in `src/` modules that are unit-tested. Inject a thin
  API interface instead (`TabsApi`, `ChromeForBridge`, `CaptureFn`, `KeyValueArea`).
* Context boundaries never throw: they return
  `Envelope<T> = { ok: true, data } | { ok: false, error }`.
* Every browser action returns an `ActionResult` with separate `success` and
  `verification`. Never report success you did not observe.
* Use `createLogger(scope)` for logs. Never log typed text, API keys or page
  secrets.
* Regenerate icons with `node scripts/generate-icons.mjs`. It needs
  Playwright; pass `NODE_PATH=$(npm root -g)` if it is installed globally.


## Engineering workflow and CI

Use `npm ci` for lockfile-reproducible installs. Claim a scoped issue and create a branch; see [handoff](AGENT-HANDOFF.md) and [contributing](CONTRIBUTING.md). CI runs typecheck, Vitest, build and Chromium E2E in separate jobs. See [workflow](../.github/workflows/ci.yml). Record the run URL and commit; do not assume green results. For local E2E install Chromium with `npx playwright install chromium`; Linux may require system dependencies and a virtual display.

Debug the background worker from chrome://extensions, inspect the side panel separately, and reload the extension after rebuilding. Use mock endpoints for automated tests. Never include real keys or tokens in fixtures, logs or screenshots.

Release procedure (proposed): review linked issues and security implications; run clean install and checks; inspect generated manifest and bundle; record version and commit; obtain owner approval for distribution. No production deployment or permission change is implied by a documentation PR.
