# Browser Intelligence Agent

A Chrome (Manifest V3) extension for an AI browser agent. It understands
instructions, operates websites through a hybrid DOM, vision and browser-control
engine, and completes multi-step workflows under your supervision.

> **Status: Milestone 2.** The browser-control engine, security baseline, side
> panel and the natural-language agent (interpret → plan → act → verify, with
> pause/resume/stop and plan approval) are complete and tested. Google Sheets
> (M3), vision (M4) and workflows (M5) are designed and come next.
> See [docs/ROADMAP.md](docs/ROADMAP.md).

## Quick start

```bash
npm install
npm run build
```

Load `dist/` as an unpacked extension at `chrome://extensions` (Developer
mode). Then click the toolbar icon to open the side panel. See
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## What works today

* **AI agent**: describe a goal in plain language. The agent turns it into a
  task spec and a plan (with conditions, loops and questions for you), then
  works step by step through any OpenAI-compatible model with tool calling.
  Every action is verified against the page, and the final summary only claims
  what was verified. Tasks can be paused, resumed (also after a browser
  restart) and stopped. The agent asks you instead of guessing.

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

## Documentation

* [Architecture](docs/ARCHITECTURE.md): module boundaries, contracts, Chrome limitations
* [Roadmap](docs/ROADMAP.md): milestones, outstanding issues, risks
* [Security](docs/SECURITY.md): permissions, policy, prompt-injection defences
* [Development](docs/DEVELOPMENT.md): build, load, test

## License

Apache-2.0
