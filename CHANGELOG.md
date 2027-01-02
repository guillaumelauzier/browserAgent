# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html) as described in [docs/RELEASE.md](docs/RELEASE.md).

No version has been published, tagged or submitted to the Chrome Web Store. Entries summarise the git history; they are not test or certification evidence (see [docs/RELEASE-CERTIFICATION.md](docs/RELEASE-CERTIFICATION.md)).

## [Unreleased]

### Added
- Job shortlist and drafts can be started from **Run a check** (#370): it compares the jobs you brought with verified facts and saves local drafts for the best ones. It opens no page and submits nothing. The list of jobs now lasts until the browser closes ([docs/RUN-PANEL.md](docs/RUN-PANEL.md#job-shortlist-and-drafts)).
- CRM review can be started from **Run a check** (#370): it reads the chosen worksheet again and prepares the changes, without a tab. Approval and writing stay in the CRM panel ([docs/RUN-PANEL.md](docs/RUN-PANEL.md#crm-review)).
- The accessibility check of the full audit finds three more problems (#351, #371): a page in another language than it declares, text that is unreadable only in dark (or only in light) display, and controls whose focus nothing marks. It presses no key ([docs/QA-ACCESSIBILITY.md](docs/QA-ACCESSIBILITY.md#rules-on-the-page)).
- User journeys see more than the page says (#349, #352, #371): a success message although the site refused the request fails the step, a dialog that opens without taking the focus is a finding, and a control in a closed menu is a doubt about the journey instead of a failure ([docs/QA-JOURNEYS.md](docs/QA-JOURNEYS.md#what-the-page-does-not-say)).
- The site map also opens links in later steps of a form that shows one step at a time (#348, #371). It does not fill in the form.
- A second set of test sites with problems the developers had not seen (#371): `npm run certify:qa:2`. The proposed gate is not met there: 15 of 22 problems found, 20 of 42 reports correct. The causes are named in [docs/QA-CERTIFICATION.md](docs/QA-CERTIFICATION.md#unseen-sites).
- User journeys can click quickly (#352, #371): `quickAfter` clicks other controls right before a step without waiting, and `holdMs` says how long the result must stay. This finds a late answer that replaces the result of a newer choice ([docs/QA-JOURNEYS.md](docs/QA-JOURNEYS.md#quick-clicks)).
- A time limit for pictures (#352, #371) in the smoke check and the full audit, set by the owner in **Run a check**. A slow page is loaded again without the browser's stored files, and only repeated slowness is reported ([docs/RUN-PANEL.md](docs/RUN-PANEL.md)).
- User journeys can check a drawing area (#352, #371): `{ "kind": "canvas", "context": "2d" }` fails when a canvas stays blank although the page says it worked. What cannot be told, as with many WebGL canvases, is uncertain and never a failure ([docs/QA-JOURNEYS.md](docs/QA-JOURNEYS.md#drawing-areas)).
- Certification of the QA loop on five synthetic sites (#371): `npm run certify:qa` runs the installed build on both builds of each site and scores the reports against a separate answer key. The proposed numbers are reached on these known sites only. A new end-to-end test goes from a finding to a mock issue, a fixed build, a regression and interrupted posts, and there is a checklist for the owner's own projects ([docs/QA-CERTIFICATION.md](docs/QA-CERTIFICATION.md)).
- Site map and coverage (#348), a new kind of run on the Workflows page: finds the pages of an approved site from its start pages, its own sitemap and its visible links, and shows by route and test role what was opened, what was not and why. Critical routes come first, and a rerun can open only changed routes. It presses nothing, sends no form and checks where a link leads before opening it. Synthetic sites only ([docs/SITE-COVERAGE.md](docs/SITE-COVERAGE.md)).
- Speed and correctness checks (#372): `npm run bench:builds` compares two builds on the same workloads and calls one faster only when the results are equal; new scenarios for a stopped worker, two projects at once, a slow provider and Stop; fixed limits on model calls, tabs, wrong rows, repeated writes and leaked text run with the existing tests. Synthetic only ([docs/SPEED-CHECKS.md](docs/SPEED-CHECKS.md)).
- Registry checks for business records (#368), not used by the extension yet: an adapter contract, owner-supplied official extracts as the pilot source, joining only on verified identity, a review queue with decision history, and a handoff for checks of individuals that keeps only a provider reference. Synthetic fixtures only ([docs/BUSINESS-REGISTRY-CHECKS.md](docs/BUSINESS-REGISTRY-CHECKS.md)).
- Run a check (#370), at the top of the Workflows page: describe a goal or fill in a form, review the exact plan of a project run, then follow it page by page, pause, resume, stop, and see what changed since the last run. The quick smoke check and the full UX audit (loading, layout at the current window size, accessibility) are available; the audit saves a report on the QA page. The other kinds are listed as unavailable. See [docs/RUN-PANEL.md](docs/RUN-PANEL.md).
- Facts from company websites can be added to a business record (#367), not used by the extension yet. What does not fit is listed with a reason. Synthetic fixtures only ([docs/BUSINESS-WEBSITE-FACTS.md](docs/BUSINESS-WEBSITE-FACTS.md)).
- Partner and competitor worksheets (#369), not used by the extension yet: rows keyed by registration, a proposed diff that keeps formulas and the owner's cells, approval bound to account, worksheet and plan, and read-back after every write. Synthetic fixtures only ([docs/BUSINESS-SHEETS.md](docs/BUSINESS-SHEETS.md)).
- Applications page (#342): a local candidate profile with sourced, verified facts and permitted uses, approved file versions, and CV and cover letter drafts that state only verified facts; no model and no submission. See [docs/CANDIDATE-PROFILE.md](docs/CANDIDATE-PROFILE.md).
- CRM: import a connections CSV the owner downloaded (#358): preview with one disposition per row, approval, verified writes that only add rows or fill blank cells, pause, resume and cancel. Importing the same file again writes nothing. Contacts the owner skipped or deleted stay out, remembered only as keyed hashes. Tested on synthetic files and a mock Sheets API, not live.
- Release gates run in CI after the build: privacy scan of tracked files and build output (#47), offline documentation link/anchor/Mermaid/schema checks (#63), lockfile-derived dependency inventory and license gate (#52), manifest permission justification and package-content audit (#60), and a release dry-run with version, changelog and checksum verification (#51).
- Release, supply-chain and Chrome Web Store readiness documentation.
- Settings → About this build shows the manifest version, build commit (short SHA, `-dirty` for uncommitted changes, full SHA copyable) and a reproducible build date (`SOURCE_DATE_EPOCH` or commit time); `check:manifest` checks the manifest version against package.json; owner guide [docs/UPDATING.md](docs/UPDATING.md) and `scripts/update-local.sh` for updating a local install without losing data (part of #46, #76).
- Local OCR calibration (#136): a fixed synthetic screenshot corpus (28 screens: zoom and display density, light/dark/low-contrast, text sizes, confusable labels, accented and non-Latin scripts, canvas text) with DOM-derived ground truth; word precision/recall and target outcomes for OCR alone, DOM only and the full resolver; `npm run eval:ocr`; [docs/OCR-CALIBRATION.md](docs/OCR-CALIBRATION.md) and ADR-015 (language data, accepted: English only).
- Governance evidence (#2): a commit-pinned component inventory with a CI check (`npm run check:inventory`), a backlog reconciliation report, structural Mermaid edge and block checks in `check:docs`, and a history secret-hygiene scan (`npm run scan:history`) with a sanitized summary in docs/SECURITY.md.
- Research certification (#42): end-to-end tests of researcher-pool waves in the real extension (1 + 4 + 4 for two waves, a register the coordinator only claims to have updated, a coordinator rollover, a browser restart, and two projects at once), against mock chat pages, Drive and Sheets. A results template for the owner-run live certification is added.

- Researcher pools: a setting for a register worksheet that several projects share. It was refused before, even with a `project_id` column. Every project on the worksheet must have it on, and the coordinator is asked to fill in `project_id` (#42).
- `npm run test:live:recovery` (#134): an opt-in run of the local recovery checklist against real Ollama and llama.cpp servers, on synthetic pages; never in CI.

- Business research (#367): a deterministic reader for the public pages of an approved company website, with evidence for every fact and contradictions kept. Not connected to the browser yet; `npm run eval:business` scores it on 100 synthetic sites ([docs/BUSINESS-WEBSITE-FACTS.md](docs/BUSINESS-WEBSITE-FACTS.md)).

### Fixed
- A forbidden text such as "NaN" is no longer found inside a longer word written in other capitals, such as "retournant" (#371).
- A form with a field named `children` was invisible to the extension: none of its fields or buttons could be read or used (#371).
- Radio buttons and checkboxes that a site hides and draws in their label counted as not visible and could not be used. They can now, when the label is visible and nothing covers it (#371).
- Typing into date, time, month, week and date-time fields left them empty, and `-5` or `1.5` in a number field became `5` (#447). These fields now get the whole value at once. A value the field does not accept is refused and the old one stays.
- Partner and competitor worksheets (#369), not used by the extension yet: a company whose register entry is dissolved, in liquidation or suspended says so instead of "Confirmed by register". Synthetic tests only.
- Connections import (#358): a cell the import fills no longer keeps the grey "missing" background BrowserAgent gave it, and a repeated contact that carries another worksheet contact's CRM ID or profile link is a question instead of a duplicate. Synthetic tests only.
- Research briefings: evidence IDs start with the project ID. Every coordinator was shown the same example, `EV-001`, so the later of two projects could be held for a duplicate evidence ID (#42).
- "Collect the email address shown on this page" (or a postal, shipping or IP address) reported the page's own URL, with no model call. Only wording about the page's address does so now; any other address is answered from the page's content (#134).
- `llama-server --no-jinja` reports tool support but refuses tool calls with HTTP 500: the request is no longer resent, and the task pauses with the advice to restart the server with `--jinja` (#134).

### Changed
- Waiting for text, an element or an address no longer fails when the page is replaced during the wait (a slow page after a click): the wait continues on the new page with the time that is left, after the policy check for its address.
- Local OCR (#136): queries match whole words of one label (no substring matches such as "Pay" in "Payment"); labels are grouped by geometry; low-density screenshots are read twice in the offscreen document, as captured and enlarged to about 1.5×, keeping the more confident read of each place; the visual resolver refuses OCR text when several DOM elements carry that exact name or when the element under it says something else. Shipped thresholds (0.8, tie margin 0.1) confirmed by the corpus.
- Master register gate (#38): another project's receipt is refused without re-reading its file, and a register row whose `project_id` differs only by letter case holds "Next" instead of being ignored.
- Privacy (#44): a site's memory reaches the model only while the task is on that site (a project the owner picked still follows the task); conversation addresses of custom research platforms are masked in logs, the audit log, panel errors and diagnostics.

### Fixed
- CRM (#76): the preview and new-row check read as many rows as the import (5,000, was 2,000), so a contact further down is updated in place instead of being offered, and possibly added, as a new row, and duplicates there are reported. Reopening a contact withdraws its recorded result, so the old status, date and colour are no longer proposed.

## [0.1.0] - not released

Development baseline. `package.json` has carried 0.1.0 since the first milestone commit; it was never tagged or published.

### Added
- Manifest V3 extension with a side panel, background service worker and on-demand content script; semantic element targeting, typed browser actions, verification and recovery (Milestones 0–1).
- Agent planning, tool calling and an OpenAI-compatible provider with origin-bound API keys (Milestone 2, #26).
- Google Sheets table jobs with column-drift detection before writes (Milestone 3, #14).
- Vision: set-of-marks screenshots, point clicks, embedded frames, visual checks, screenshot freshness and OCR/target confidence contracts (Milestone 4, #16, #17).
- Workflow schema validation, versioned definitions, run checkpoints and the workflow engine (Milestone 5 in progress, #18, #19).
- Research sessions, delegation, rounds, budgets, reports and Drive publishing with verification and completion barriers (Milestone 6, #21, #22, #23).
- Research loop: dispatch ledger, provider capability checks and remediation, operations view and emergency stop, cross-project isolation and audit redaction (Milestone 7, #39, #40, #41, #43).
- Multi-tab ownership and execution budgets, approval expiry and revalidation, multilingual and icon-only sensitive action detection (#20, #24, #25).
- Governance, architecture, security, privacy, testing and certification documentation; CI running typecheck, unit/integration tests, build and Chromium E2E.

[Unreleased]: https://github.com/guillaumelauzier/browserAgent/commits/main
[0.1.0]: https://github.com/guillaumelauzier/browserAgent/commits/main
