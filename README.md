# Browser Intelligence Agent

A Chrome (Manifest V3) extension for an AI browser agent. It understands
instructions, operates websites through DOM and browser-control engines (visual intelligence is planned), and completes multi-step workflows under your supervision.

> **Status:** M0–M3 and M6 implementation present; historical mock-based verification is recorded in [M6 report](docs/MILESTONE-6-REPORT.md). M7 initial research loop implementation is present with reported mock tests; expandable researcher pools, coordinator rollover and master register verification remain outstanding. Real-service validation remains outstanding. M4 visual intelligence (`src/vision`: screenshots with consent and redaction, point clicks, frames, visual checks, DOM-first visual targets) and the M5 workflow engine (`src/workflows`: versioned definitions, checkpoints, restart reconciliation) are implemented with mock-based tests. M8 recovery supervisor, M9 local memory records and M10 delegation (`src/agent/multi`, behind the experimental `agent.delegation.enabled` setting, off by default; mock-tested only) are present. See [roadmap](docs/ROADMAP.md) and [engineering backlog](https://github.com/guillaumelauzier/browseragent/issues).

## Quick start

```bash
npm install
npm run build
```

Load `dist/` as an unpacked extension at `chrome://extensions` (Developer
mode). Then click the toolbar icon to open the side panel. See
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md). To update a local install from
Terminal without losing settings, follow [docs/UPDATING.md](docs/UPDATING.md);
**Settings → About this build** shows the version, commit and build date that run.

## What works today

* **Tables (Google Sheets or CSV)**: map columns to inputs and outputs, then
  run the agent on every row with one approved plan, or review each row
  manually. Results are written back and read back to verify them, existing
  values are kept unless you allow overwriting, progress is tracked in a status
  column, duplicates are skipped, and jobs resume after interruptions.
  LinkedIn rows are always manual: the job never opens LinkedIn; it shows a
  link you open yourself, then you enter the values.

* **AI agent**: describe a goal in plain language. The agent turns it into a
  task spec and a plan (with conditions, loops and questions for you), then
  works step by step through any OpenAI-compatible model with tool calling.
  Every action is verified against the page, and the final summary only claims
  what was verified. Tasks can be paused, resumed (also after a browser
  restart) and stopped. The agent asks you instead of guessing.

* **Page questions without the model**: "How many visible Delete buttons are
  there?", "Is the Save button enabled?", "What are the options in the Country
  dropdown?", "Verify that the page shows "Order saved"". These are answered in
  code from one read of the page, with the evidence and no model call. See
  [supported phrasings](docs/DOM-QUERIES.md).

* **Browser control**: navigate, back/forward, reload, open/switch/close tabs,
  and wait for loads, all with completion detection.
* **DOM intelligence**: snapshots of interactive elements with ARIA roles,
  accessible names and stable refs. A locator targets by role, name, text,
  label, placeholder or selector, and **refuses ambiguous targets** instead of
  guessing.
* **Interaction**: click (realistic pointer sequence and occlusion
  hit-testing), type (works with React-style controlled inputs), key presses,
  scroll (page or app containers), select, check, and text extraction.
* **Verification**: every action reports what was observed afterwards
  (`verified`, `no_observable_change` or `failed`), separately from whether it
  executed.
* **Safety**: per-site permissions, domain allow and block lists, approval for
  sensitive actions in every mode, a password/OTP/payment typing block,
  LinkedIn kept manual-only, and an audit log in IndexedDB.

* **Research loop** (side panel → Loop): a ChatGPT conversation hands out
  assignments; the extension types them into your Perplexity and Gemini
  conversations, verifies each agent's Google Doc in Drive (read-only), and
  asks for the next round only when both are verified. Read
  [the risks](docs/RESEARCH-LOOP.md) first: it automates chat websites.

## Documentation

Start with the [documentation index](docs/INDEX.md): every document by category, audience and status.

* Privacy: [PRIVACY.md](PRIVACY.md)
* Security: [SECURITY.md](SECURITY.md) (private reporting), [security architecture](docs/SECURITY.md), [incident response](docs/INCIDENT-RESPONSE.md)
* Governance: [GOVERNANCE.md](GOVERNANCE.md), [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md), [CLAUDE.md](CLAUDE.md), [ownership](docs/OWNERSHIP.md)
* Product and architecture: [about](docs/ABOUT.md), [architecture](docs/ARCHITECTURE.md), [roadmap](docs/ROADMAP.md)
* Operations: [operations](docs/OPERATIONS.md), [development](docs/DEVELOPMENT.md), [updating a local install](docs/UPDATING.md), [CRM setup guide](docs/CRM-SETUP.md)
* Research: [research loop](docs/RESEARCH-LOOP.md), [orchestration spec](docs/RESEARCH-ORCHESTRATION.md), [provider compatibility](docs/PROVIDER-COMPATIBILITY.md)
* Certification (not yet certified): [real-service](docs/REAL-SERVICE-CERTIFICATION.md), [live CRM Sheets test](docs/LIVE-SHEETS-TEST.md), [release](docs/RELEASE-CERTIFICATION.md)

## License

Apache-2.0

## Engineering governance

See the [documentation index](docs/INDEX.md#governance-and-contribution) and [CI](https://github.com/guillaumelauzier/browseragent/actions).


## Architecture and implementation boundaries

```mermaid
flowchart LR
 UI[React side panel] --> BG[MV3 background]
 BG --> BC[BrowserController]
 BC --> DOM[Content script and DOM]
 BG --> AI[Agent and research orchestration]
 AI --> API[Configured model APIs]
 BG --> DB[(IndexedDB)]
 BG --> G[Google Sheets and Drive]
```

Stack: TypeScript, React, Vite, Chrome MV3, IndexedDB, Vitest and Playwright. Chrome 116+; see [development](docs/DEVELOPMENT.md) for Node and npm requirements, provider setup and Google OAuth. Main directories: extension/ (entry points), src/ (reusable services), tests/ (unit, integration, E2E), docs/ (engineering knowledge).

For reproducible development run `npm ci`, `npm run typecheck`, `npm test`, `npm run build` and `npm run test:e2e` after installing Playwright Chromium. Historical test results are not current certification. Known limits include synthetic input, main-frame targeting, real OAuth/provider validation, context growth and service-worker interruptions. Read [security](docs/SECURITY.md) before enabling external providers. New contributors start with [agent handoff](docs/AGENT-HANDOFF.md) and the [issue backlog](https://github.com/guillaumelauzier/browseragent/issues).

