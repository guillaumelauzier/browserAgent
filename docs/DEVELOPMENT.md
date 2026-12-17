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

`npm run dev` rebuilds the main bundle on change. The content script has its
own build (`vite build -c vite.content.config.ts`), so re-run `npm run build`
after changing content-side code, then click the reload icon on
`chrome://extensions`.

## Using Milestone 1

* **Control**: navigate, go back or forward, reload, open tabs, and run any
  page action (click, type, press key, scroll, select, check, read text, wait
  for text, inspect, screenshot). Targets are semantic: role, accessible name,
  text, label, placeholder, CSS selector, or a `ref` from the Inspector.
* **Inspector**: lists the page's interactive elements with roles, names and
  refs. Use **Click**, or **Use as target**, to act on one of them.
* **Timeline**: live list of every action with risk and verification evidence.
* **Audit**: the persistent IndexedDB log, typed text redacted.
* **Settings**: execution mode, domain allow and block lists, granted sites,
  privacy consent.

Sensitive actions (submit, send, delete, buy, and so on) open an approval bar
at the bottom of the panel.

## Tests

```bash
npm test              # unit + integration (Vitest, jsdom, fake-indexeddb)
npm run typecheck
npm run test:e2e      # builds dist-e2e/ and runs Playwright against real Chromium
```

* `tests/unit`: pure logic and the DOM layer in jsdom. `tests/setup.ts`
  gives elements a non-zero layout box, because jsdom has no layout engine.
* `tests/integration`: `BrowserController` pipeline with fakes, the
  IndexedDB audit log, navigation, the content bridge and screenshots.
* `tests/e2e`: loads the real unpacked extension into Chromium and drives it
  through the real message path (panel → service worker → content script)
  against local fixture pages served by `tests/e2e/server.mjs`.
  * The `e2e` build mode adds `host_permissions` for `127.0.0.1` and
    `localhost`. Optional permissions need a user gesture and a browser
    prompt, which automated tests cannot provide.
  * Playwright must match the browser that is installed. This repo pins
    `@playwright/test` to an exact version for that reason.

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
