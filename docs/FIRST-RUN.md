# First run: local Ollama and BrowserAgent

This is a supervised development-build smoke test, not production certification. See [DEVELOPMENT.md](DEVELOPMENT.md) for installation from source, [RELEASE.md](RELEASE.md#installing-a-development-or-candidate-package) for installing a packaged zip, and [RELEASE-CERTIFICATION.md](RELEASE-CERTIFICATION.md) for release gates. To update later without losing settings, follow [UPDATING.md](UPDATING.md). Record the build from **Settings → About this build** (version, commit, build date) with every smoke result.

## Connect local inference
Start Ollama, run `ollama pull qwen3:8b` and `ollama list`. In Settings > Model provider choose Ollama (local), base URL http://localhost:11434/v1, model qwen3:8b, blank API key, images off. Save and test connection. If origin access is denied, follow the Ollama origin configuration in DEVELOPMENT.md; prefer the specific extension origin. Keep the server local. Grant only the required site permissions and review model data consent.

## Agent tab
The current-tab indicator identifies the target. Keep Supervised mode. Enter a goal, select Start task, review the proposed plan and approve only expected actions. Inspect results and verification evidence; use Pause or Stop on unexpected behavior.

### Smoke 1: read only
Prompt: Inspect the current webpage. Identify its title, URL, main purpose and visible navigation elements. Summarize your findings. Do not click, type, submit, modify or delete anything.
Expected: grounded summary or explicit permission/inspection error; no changes.

### Smoke 2: navigation
Prompt: Open https://example.com in a new Chrome tab. Wait for the page to load, read its heading and main paragraph, and report the result. Do not modify any existing tabs.
Expected: one new tab, Example Domain heading, no changes to existing tabs. Approve site access if requested.

### Smoke 3: safe extraction
On example.com ask: List visible links and their destinations without clicking them.
Expected: observed links only; no navigation.

## Other tabs
Data: authorized Sheets or CSV jobs. CRM: user-assisted profile review, approved updates and ICP classification; set it up with the [CRM setup guide](CRM-SETUP.md) (reference: [CRM.md](CRM.md)), and run the [live Sheets test](LIVE-SHEETS-TEST.md) on a synthetic spreadsheet before using real contacts. Research: API/manual relay projects. Loop: continuous coordinator/researcher conversations; see [RESEARCH-LOOP.md](RESEARCH-LOOP.md). Workflows: reusable procedures. Browser: direct browser controls and inspection.

Do not start live continuous research or bulk CRM writes until isolated pilot checks pass. Never bypass LinkedIn restrictions. Keep actual conversation links, sheet IDs, credentials and contact records out of GitHub.

## Troubleshooting
Missing model: ollama pull qwen3:8b. Connection refused: start Ollama and check curl http://localhost:11434/v1/models. Permission error: review Chrome site grants and Ollama origin settings. Invalid tool calls or repeated actions: stop, inspect redacted error evidence and file a defect. Slow inference: reduce concurrent tasks or use a smaller tool-capable model. Do not blindly retry uncertain actions.

Record candidate SHA, model, test, expected and observed outcome, pass/fail and redacted error. These steps are instructions, not evidence that live tests passed.
