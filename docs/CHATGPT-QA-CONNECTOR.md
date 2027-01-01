# Browser Intelligence Agent — private ChatGPT QA connector

**Status: implementation candidate; private synthetic QA only.** This
connector is a first phase of direct ChatGPT integration. It does not connect
to the production extension's side panel, an owner's signed-in Chrome
profile, research conversations, model provider, or external accounts.

## Local dashboard

On macOS/Linux, from a trusted, clean BrowserAgent checkout after dependency
installation:

```bash
npm ci
npx playwright install chromium
node --test qa-mcp.test.mjs
node qa-mcp.mjs --dashboard --enable-fixture-runs
```

Open [the QA dashboard](http://127.0.0.1:9324/) in the browser. Click **Run
fixture test suite** and wait for the verified test status. Stop with Ctrl+C.
The dashboard defaults to read-only without the explicit
`--enable-fixture-runs` flag. The connector only starts
`npm run test:e2e` with a fixed QA configuration, JSON and progress reporters, and one bounded retry of unexpected failures. The QA
launcher selects an available IPv4 loopback port for each run and passes it
to the synthetic build, fixture server, mock provider endpoints and Playwright
assertions. An existing manual fixture server on port 4173 can remain running:
QA never reuses it or stops it. Playwright still refuses any collision if the
chosen port is claimed before its server starts. QA's isolated Chromium maps
the reserved host `bia-ungranted.test` to the same fixture listener, preserving
the ungranted-origin tests without requiring macOS to bind 127.0.0.2.
The normal fixture server and ordinary E2E command retain the original port
and origin defaults. No production host permissions or provider endpoints
are changed.

The job uses the real unpacked E2E-mode extension in isolated Playwright
Chromium contexts, synthetic fixture pages and mocked providers/Google
endpoints. No real service credentials are needed. The connector does not
install Chromium automatically, and it should be used with the Chromium
preflight from #317/#318. A separate raw Playwright report, if needed for deeper local diagnosis, can be produced by running the normal E2E command manually (not concurrently with the connector).

## Connect ChatGPT conversations privately

For multiple conversations, use the stateless loopback MCP HTTP endpoint,
sharing the same process as the dashboard. Start it only when you intend
to make synthetic QA available to your authorized ChatGPT workspace:

```bash
node qa-mcp.mjs --dashboard --mcp-http --enable-fixture-runs
```

The dashboard is at 127.0.0.1:9324 and the MCP endpoint is
`http://127.0.0.1:9324/mcp`. Both bind to IPv4 loopback only. Do not
publish, port-forward, or bind this service to a public network.

Use the official [Secure MCP Tunnel setup guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
and [tunnel-client release](https://github.com/openai/tunnel-client/releases/latest).
Create/manage a tunnel in your intended Platform organization, associate it
with the intended ChatGPT workspace, and authorize a restricted runtime key
for tunnel use. Keep credentials local (secure input or environment
reference); never paste them in a conversation, source file or screenshot.

Run `tunnel-client help quickstart` to check the installed CLI. Create an
HTTP profile using the local MCP URL above. Follow the guide for
`tunnel-client doctor --profile <name> --explain` and
`tunnel-client run --profile <name>`. Keep both the local QA server
and tunnel-client running.

In ChatGPT Plugins, add a private custom MCP server with Connection: Tunnel,
select the same tunnel, review the permissions and install the plugin. Name
it **Browser Intelligence Agent QA**. Select it in an authorized conversation
and call `browser_agent_qa_status` first. Use the private HTTP endpoint via
the tunnel rather than launching a separate stdio child for each chat. The
server supports legacy initialize-based requests and sessionless discovery;
actual tunnel and ChatGPT discovery compatibility must still be verified
with MCP Inspector and a real owner-authorized plugin call.

Local stdio development is also supported:
`node qa-mcp.mjs` (read-only), or
`node qa-mcp.mjs --enable-fixture-runs`. The stdio process has independent
in-memory state. Do not start duplicate processes while the dashboard or
suite is running.

## Tools and result contract

| Tool | Arguments | Result |
|---|---|---|
| browser_agent_qa_status | empty object | Current run state, whether the owner enabled runs, live progress, and the last sanitized test-level result |
| browser_agent_qa_start | empty object | Starts the single fixed fixture suite if locally enabled; returns immediately so clients can poll status |

States: idle, running, passed, failed, error. Results include:

- The launch revision and checkout cleanliness, Playwright outcome counts
  (expected, unexpected, flaky, skipped), global error count, elapsed time and
  subprocess exit code. Setup/report failures use fixed reason codes such as
  `fixture_port_occupied`, `chromium_missing`, and `global_setup_error`.
- While running, build/setup or testing phase, number of collected tests,
  number of distinct tests with completed attempts, total completed attempts,
  current test declaration (file and line), and the last completed attempt's
  status and duration. Counts of completed attempts include retries. Progress
  can lag by a polling interval and is not an assertion of success.
- After completion, each test's outcome, repository-relative file and
  declaration line, source-verified static title (or file/line fallback for
  runtime-generated or unrecognized titles), total attempt duration, and
  individual attempt status/duration. Failed attempts include a fixed
  diagnostic category, sanitized description, and assertion line if available.
  Skipped tests include recognized reason codes or an explicit unknown reason.
  `diagnosticsComplete` indicates that collected rows reconcile with the
  aggregate counts.
- At most one automatic Playwright retry on an unexpected failure. A pass on
  retry remains flaky, not a clean pass. No separate full-suite rerun is
  triggered. The 20-minute overall budget includes retries.
- The dashboard shows errors/skips and all attempt durations and offers a
  **Download sanitized JSON report** link for the terminal state only. The
  same sanitized result is available through `browser_agent_qa_status`.
  The raw reporter file is never downloadable.

Expected means Playwright's expected outcome, not necessarily a literal
passing assertion. A nonzero exit, unexpected/flaky outcomes, global setup
errors, no executed tests, missing/invalid reports or incomplete diagnostics
must not be treated as a pass. Raw errors, expected/received payloads, stacks,
absolute paths, page contents, URLs and attachments are not shared.

Example prompts after connection:

- "Run the synthetic fixture suite. Poll progress and list failures, skips,
  their diagnostic messages and attempt durations."
- "Which tests needed a retry? Report flaky tests as failures of the clean
  pass gate."
- "Check whether the current run has any setup errors. Do not guess."

Results are shared across the local QA process and are lost when it restarts.
Download the sanitized report before restarting if you need to keep it.
The mock Ollama tests run even while a real Ollama uses port 11434: the mock
listens on a free port that only the test browser is sent to. The suite
intentionally skips mock page-read tests when port 4191 is occupied, and the optional tab benchmark
unless `BENCH_E2E=1` is enabled. The fixed QA environment does not enable the
benchmark. These are recognized reasons, not assumptions about a particular
run; the reporter must record an actual matching skip annotation. The QA
runner never stops a real local model. Raw temporary JSON reports and test
outputs are removed on normal completion.

## Security and limitations

- No arbitrary command, URL, selector, file path, prompt or model config can
  be supplied. Only the existing synthetic suite may run. No external
  Chrome messaging, browser permissions or live-profile access.
- Starting is disabled until the local operator explicitly enables runs.
  Start and status accept an optional UUID v4 `requestId`. Start returns the
  ID and reusing it returns the same run in this process. Use that ID with
  `browser_agent_qa_cancel` and poll until `cancelled`. A new run waits until the
  child job exits and cleanup finishes. Older runs retain summary counts.
  The process retains up to 128 accepted identities and refuses new ones
  after capacity. A restart clears the in-memory history and unknown IDs
  have no cross-restart replay guarantee. The dashboard accepts a start only
  with exact local Host and Origin plus an ephemeral same-origin token;
  framing and cross-origin reads are denied. The optional HTTP MCP route
  accepts local JSON POST requests only, rejects browser origins/cookies,
  has a 64 KiB request limit and does not expose raw report data.
- The local runtime is trusted. Untrusted processes already running as the
  same OS user could launch the tests directly. Use workspace access
  controls and the private tunnel; this is not a public authentication
  service. Never share the tunnel publicly.
- Only one concurrent test job per checkout is allowed by this connector:
  a local exclusive lock refuses parallel jobs. An abrupt process kill
  may leave a stale lock in the system temporary directory; verify that
  no QA/Playwright job is running before cleaning it manually. Do not run
  an ordinary E2E/build command concurrently. The test job has a
  20-minute limit and is terminated as a process group on timeout.
- A bounded report parser rejects malformed/oversized reports and reconciles test-level counts.
  Credential environment variables are not forwarded to the test process;
  the only fixture inputs from the MCP client are fixed tool names and request IDs.
- A previous macOS dashboard run collected 150 tests (145 expected, one unexpected, four skipped); the updated detailed reporter and owner tunnel call still need end-to-end verification.
  This feature is not a guarantee that the extension works, nor an
  authorization for general browser automation.

## Phase 2 — automated transport review

A separate reviewed integration must support locally paired ChatGPT clients,
project and tab identity binding, explicit owner approval before execution,
existing BrowserAgent action policy and approvals, scoped progress and
result access, revocation, idempotency, interruption recovery, and a
separate release decision for any private result transfer. Do not turn the
QA endpoint into a generic browser-control or shell endpoint. Preserve the
[privacy policy](../PRIVACY.md) and [security policy](../SECURITY.md).

## Local task inbox pilot (#321)

Settings → Private task inbox uses owner-transferred packets. The tab must be
an accessible page of one active test environment in a project without saved
roles. Use a dedicated test page. The inbox accepts one capability,
`check_page_title`, and returns either `title_present` or `title_missing` after
the owner approves the check and separately releases the result. It never
copies the title, origin, project ID or document ID into a response.

1. Ask the intended conversation for a UUID v4 and enter it under
   **Conversation UUID**. Open the test page and choose **Preview active
   page**, review the exact address, and choose **Pair this page**. Copy the
   pairing packet to the intended conversation only.
2. Copy the conversation's version 1 packet into **Task packet**. A proposal
   needs exactly `version`, `operation: "propose_task"`, `clientId`,
   `grantId`, a new UUID v4 `requestId`, and
   `capability: "check_page_title"`. Status, cancellation, and result
   packets reuse those three IDs and use `get_task_status`, `cancel_task`,
   or `get_released_result` without `capability`.
3. Review the pending request and choose **Approve title check**. Share the
   result only after **Release title result for copying**. The status packet
   omits the observation, even after release. If a browser action or restart
   interrupts the observation, use a fresh request after checking the page.

A pairing is a 15-minute capability for one client, project and document. A
reload, removal, or replaced tab revokes it. Browser restart clears the
inbox. Existing requests are replay-safe within the pairing. Revoke a
pairing to remove its local records. The conversation UUID labels the
owner's pairing and the grant ID is an unguessable bearer value. Only the
local owner transfers and approves packets, so this pilot does not use a
conversation identity asserted over a network. Automatic ChatGPT transport,
identity assurance through a tunnel, and owner live validation remain
tracked in #321.
