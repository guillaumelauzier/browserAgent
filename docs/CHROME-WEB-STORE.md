# Chrome Web Store readiness

Status: NOT SUBMITTED. This is a readiness checklist and draft disclosure, not a compliance certification. Submission, store listing, developer account changes and publication require explicit owner approval and the gates in [RELEASE-CERTIFICATION.md](RELEASE-CERTIFICATION.md) and [RELEASE.md](RELEASE.md).

## Single purpose (draft)
Browser Intelligence Agent is a side-panel assistant that carries out web tasks the user describes, on pages the user grants it, under the user's supervision and approval: reading and operating pages, filling tables from web data, and coordinating research conversations the user configured.

Reviewer note: the research-loop and Google Sheets features are part of "carrying out web tasks the user describes"; the store reviewer may still judge them a second purpose. Confirm the wording with the owner before submission.

## Permission justification
Machine-readable source: [scripts/manifest-permissions.json](../scripts/manifest-permissions.json). `npm run check:manifest` fails when the manifest declares anything not justified there, when an entry is stale, when a listed source pattern no longer exists, or when this page does not name an entry. Evidence was verified with `grep` on base `e4aa2bf`.

| Manifest entry | Kind | Feature | Source evidence | Install warning |
|---|---|---|---|---|
| `sidePanel` | permission | All UI lives in the side panel; the toolbar action opens it | `extension/background/index.ts` (`chrome.sidePanel.setPanelBehavior`) | none |
| `storage` | permission | Local-only settings, provider and research configuration (`chrome.storage.local`); agent tab ownership and Google access token in memory (`chrome.storage.session`). No `storage.sync` | `src/storage/settings/SettingsStore.ts`, `extension/background/index.ts`, `src/integrations/google-sheets/GoogleAuth.ts` | none |
| `scripting` | permission | Injects the content script that reads and operates a page, only on hosts the user granted | `src/browser/content-bridge/ContentBridge.ts`, `src/browser/navigation/NavigationController.ts` (`chrome.scripting.executeScript`) | none on its own |
| `activeTab` | permission | Temporary access to the current tab after the user clicks the action. No API names it; **review whether it is still needed** (the panel otherwise requests host access explicitly) | implicit grant on action click (`openPanelOnActionClick: true` in `extension/background/index.ts`) | none |
| `tabs` | permission | Current tab URL/title in the panel, agent-owned tab tracking, research tabs, screenshot capture after approval | `src/browser/tabs/TabManager.ts`, `src/ui/hooks/useActiveTab.ts`, `src/browser/screenshots/ScreenshotController.ts` | "Read your browsing history" |
| `alarms` | permission | Wakes the service worker once a minute to advance a research loop the user started, and once at a research project's round deadline the user set | `extension/background/index.ts` (`chrome.alarms?.create('bia-research-loop'`), `src/research/deadlineAlarms.ts` (one-shot `bia-research-deadline:<project>` alarm) | none |
| `offscreen` | permission | Hosts the bundled local OCR engine (Tesseract.js worker + WebAssembly, which the service worker cannot run) in an offscreen document. Created only when the user turned on local OCR (Settings → Privacy, off by default) and the agent asks to find text on screen; closed after a minute idle. Screenshots read there never leave the device (#3) | `src/vision/OffscreenOcrEngine.ts` (`chrome.offscreen.createDocument`, `chrome.offscreen.Reason.WORKERS`), `extension/offscreen/ocr.ts` | none |
| `tabGroups` | permission | Names the tab group of a research project's session tabs with the project's display name (sanitized: control characters, URL-, host-, e-mail- and ID-like words removed; cut to 40 characters), when the owner turned on *Group tabs by project* (#66). Grouping itself is `chrome.tabs.group`; only groups the extension created are titled. Owner decision 2026-12-19 | `extension/background/index.ts` (`tabGroupsApi.update(groupId, { title: sessionGroupTitle(title) })`), `src/research/loop/SessionTabPlan.ts` (`sessionGroupTitle`) | none |
| `notifications` | permission | Owner alerts for research loops (item 72): a desktop notification when a loop needs the owner, an approval waits, a coordinator rollover needs approval, research is complete, or an emergency stop is done. Generic text only (no URLs, IDs or prompt text); a project's local name only when the owner opted in for that project (off by default). At most one alert per loop and kind every five minutes; a click opens the side panel. Owner decision 2026-12-19. Also the "Human verification required" notification (#157): site host only, no page content, off unless the owner turns it on in Settings | `extension/background/index.ts` (`notificationsApi.create(id`), `src/research/loop/ownerAlerts.ts` (`ALERT_TEXT`), `src/background/verification.ts` | none |
| `identity` | optional permission | Google sign-in for Sheets/Drive, requested when the user clicks "Connect Google" | `src/integrations/google-sheets/GoogleAuth.ts`, `src/ui/api/googlePermissions.ts` | shown when requested |
| `<all_urls>` | optional host permission | Requested at runtime from a user gesture: one site at a time, or all sites (required by `captureVisibleTab`); Google API origins with `identity`; provider API origins the user configures | `src/ui/hooks/useActiveTab.ts`, `src/ui/api/googlePermissions.ts`, `src/ui/components/ProviderSettings.tsx` | shown when requested |

No `host_permissions` or static `content_scripts` are declared; the content script (`content.js`) is injected on demand. The E2E build adds localhost host permissions; `check:manifest --dist` rejects a package whose manifest differs from `extension/manifest.json`.

The permission table in [docs/SECURITY.md](SECURITY.md#chrome-permissions) lists the same install-time permissions; this page and the JSON table are the reference.

Not requested: `cookies`, `webRequest`, `debugger`, `history`, `downloads`, `clipboardRead`, install-time host access. The optional `oauth2` manifest block is added only when the build sets `BIA_GOOGLE_CLIENT_ID` (a public client id, never a secret).

## Data disclosure (maps to [PRIVACY.md](../PRIVACY.md))
Draft answers for the store's privacy practices form. They describe the current design; owner and reviewer must confirm against the candidate build.

| Store data category | Collected? | Where it goes | Consent / control | Policy reference |
|---|---|---|---|---|
| Website content (page text, structure) | Processed when the user runs a task | Sent to the model provider the user configured | Settings → Privacy "allow page text" consent (`allowExternalModelText`), off until enabled | PRIVACY.md "Authorized transfers" |
| Screenshots | Only when the user approves vision use | Vision provider the user configured | Separate screenshot consent (`allowExternalModelScreenshots`) | PRIVACY.md "Authorized transfers" |
| Screenshots read by local OCR | Only with the separate local OCR consent | Nowhere: read on this device by the bundled engine, not stored; only the click target found is used | `allowLocalOcr`, off by default, independent of screenshot sharing | PRIVACY.md "Data handling" |
| Authentication information (provider API key, Google token) | Stored locally | API key bound to its origin; Google token in memory only | User enters/connects; Disconnect revokes | PRIVACY.md "Data handling", SECURITY.md |
| Web history (tab URLs/titles) | Read locally for the current task | Not sent anywhere except as part of task content above | `tabs` permission, per-site grants | PRIVACY.md "Data handling" |
| User-provided content (instructions, research prompts, table data) | Stored locally | Model provider, Google Sheets/Drive, or chat conversations the user configured | Per-integration consent and approvals | PRIVACY.md "Private configuration" |
| Personal communications, financial, health, location | Not collected | — | — | — |

Store certifications to confirm before submission: data is not sold; not used for unrelated purposes; not used for creditworthiness. No telemetry, analytics or remote configuration exist in the source. Local storage is not protection against a compromised device. The privacy policy URL must point at a published copy of PRIVACY.md approved by the owner.

## Remote code
All scripts are bundled; `content_security_policy.extension_pages` is `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'` (checked by `check:manifest`). Model output is never evaluated as code.

`'wasm-unsafe-eval'` (#3) is the one addition to `'self'`: Chrome requires it before an extension page or worker may compile WebAssembly, and the bundled local OCR engine (Tesseract.js core, `ocr/tesseract-core-simd-lstm.wasm.js` in the package) is WebAssembly. It allows `WebAssembly.compile`/`instantiate` of code already in the package; it does **not** allow `eval()`, `new Function()` or string timers, and scripts still load only from the package. `check:manifest` accepts exactly `'self'` and `'wasm-unsafe-eval'` in `script-src` and rejects `'unsafe-eval'`, `'unsafe-inline'`, `'unsafe-hashes'`, `data:`, `blob:`, wildcards and remote hosts (`cspProblems` in `scripts/manifest-audit.mjs`). All OCR engine files (worker, WASM core, English language data) are packaged; the offscreen document refuses engine paths outside the extension origin (`assertPackagedPaths`), so Tesseract.js never falls back to its CDN defaults.

**Owner decision (2026-12-19, repository owner):** accepted for the Chrome Web Store build: `'wasm-unsafe-eval'` in the extension pages' CSP, the `offscreen` permission, and the package growing by about 7 MB for the bundled OCR engine and English language data (#3, PR #118).

## Accessibility notes
- The side panel uses semantic React components; 26 files under `src/ui` set `aria-*` or `role` attributes. There is no automated UI accessibility test (axe or similar) and no screen-reader pass on record.
- Before submission: keyboard-only walkthrough of task, approval and settings flows; visible focus; contrast check of the theme; screen-reader labels on icon-only buttons; store screenshots with alt text. Record results; do not claim WCAG conformance without them.

## Package contents policy
`npm run check:manifest -- --dist dist` inspects the built package and fails on: source maps or `sourceMappingURL` comments, `.env` files, test files or directories, `node_modules`, `.git`, TypeScript sources, keys or `.crx`, OS metadata, logs and archives, a manifest whose permissions differ from the source manifest, an E2E manifest, or a manifest that references a missing file. The production build has no source maps (`vite.config.ts` enables them only outside production mode).

## Submission checklist (all require owner approval)
- [ ] Release gates in [RELEASE.md](RELEASE.md) pass on the candidate SHA; certification status updated.
- [ ] `activeTab` need reviewed with a manual test; see [activeTab review](#activetab-review). Removal is an owner decision.
- [x] `THIRD_PARTY_NOTICES.txt` included in the package: the build emits it (`vite.config.ts`) and fails if a bundled dependency has no license text ([SUPPLY-CHAIN.md](SUPPLY-CHAIN.md)).
- [ ] Single-purpose statement, permission justifications and data disclosure above confirmed by the owner.
- [ ] Privacy policy published at an owner-approved URL.
- [ ] Store listing: description, 128px icon, screenshots and promotional images using synthetic data only (no private conversations, Drive ids or account names).
- [ ] Accessibility walkthrough recorded.
- [ ] Package built from the tagged commit with `npm ci && npm run build`, checksums from `npm run release:dry-run` attached to the release record.
- [ ] Owner uploads the package; this repository's automation never submits.

## activeTab review

Status: **proposal, manifest unchanged.** No source file calls an API by the name `activeTab`, but the permission is not necessarily unused: Chrome grants it implicitly when the user clicks the toolbar action, and the action opens the side panel (`openPanelOnActionClick: true`). While that grant lasts, `chrome.scripting.executeScript` and `chrome.tabs.captureVisibleTab` work on the current tab without a host permission. Removing `activeTab` could therefore turn "click the action, then act on this page" into a host-permission prompt.

Before deciding, run this manual check on a build without `activeTab` (the automated suite grants localhost host permissions in the E2E build, so it cannot detect the difference):

1. Install the build fresh, with no optional host permissions granted.
2. Open an `https://example.com` page, click the toolbar action, and ask the agent to read the page.
3. If the agent can read the page without a permission prompt only when `activeTab` is present, keep it and record that as its justification; otherwise remove it from `extension/manifest.json` and `scripts/manifest-permissions.json` together.
