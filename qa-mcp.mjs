// Local, dependency-free MCP stdio endpoint. Synthetic E2E only.
// No extension messages, browser-profile access or arbitrary commands.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, open, readFile, realpath, readdir, lstat, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const LIMIT_MS = 20 * 60_000;
const MAX_REPORT = 32 * 1024 * 1024;
const MAX_TESTS = 500;
const RETRY_LIMIT = 1;
const FILE_NAME = /^[a-z0-9-]+\.spec\.ts$/;
const OUTCOMES = ['expected', 'unexpected', 'flaky', 'skipped'];
const ATTEMPT_STATUSES = ['passed', 'failed', 'timedOut', 'skipped', 'interrupted'];
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_REQUEST = 64 * 1024;
const MAX_REQUEST_IDS = 128;
const REQUEST_ID = '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
const requestIdPattern = new RegExp(REQUEST_ID);
const requestSchema = { type: 'object', properties: { requestId: { type: 'string', pattern: REQUEST_ID } }, additionalProperties: false };
const TOOLS = [
  { name: 'browser_agent_qa_status', description: 'Read aggregate synthetic QA progress and result counts. Omit requestId for the latest run.',
    inputSchema: requestSchema, annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'browser_agent_qa_start', description: 'Start the fixed synthetic suite if locally enabled. Supply a UUID v4 requestId to safely replay a request in the same connector process.',
    inputSchema: requestSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
  { name: 'browser_agent_qa_cancel', description: 'Cancel the named synthetic fixture run and wait for status to confirm cleanup.',
    inputSchema: { ...requestSchema, required: ['requestId'] }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
];
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const count = (v) => Number.isSafeInteger(v) && v >= 0;

/** Allowlist numeric fields; never transmit raw reporter sections, errors, URLs or attachments. */
export function summarizeReport(report, exitCode) {
  const s = report?.stats;
  if (!object(s) || !['expected', 'unexpected', 'flaky', 'skipped'].every((k) => count(s[k])) ||
      !Number.isFinite(s.duration) || s.duration < 0 || !Array.isArray(report.errors)) {
    return { state: 'error', reason: 'invalid_report' };
  }
  const counts = { expected: s.expected, unexpected: s.unexpected, flaky: s.flaky, skipped: s.skipped };
  const executed = counts.expected + counts.unexpected + counts.flaky;
  const globalErrors = report.errors.length;
  const state = globalErrors || !executed ? 'error' :
    exitCode !== 0 || counts.unexpected || counts.flaky ? 'failed' : 'passed';
  // Give the owner a bounded diagnosis, never the underlying message or path.
  const messages = report.errors.map((error) => typeof error?.message === 'string' ? error.message : '');
  const reason = globalErrors ? (
    messages.some((m) => /E2E preflight: the pinned Playwright Chromium executable is missing or not executable/.test(m)) ? 'chromium_missing' :
    messages.some((m) => /already used|EADDRINUSE/i.test(m)) ? 'fixture_port_occupied' :
    'global_setup_error'
  ) : !executed ? 'no_tests_executed' : undefined;
  return { state, counts, globalErrors, durationMs: Math.round(s.duration), exitCode, ...(reason && { reason }) };
}

// Only checked-in synthetic test source can supply titles. Dynamic or unrecognized
// titles fall back to the repository-relative test file and declaration line.
function testFile(value) {
  if (typeof value !== 'string') return null;
  const m = /^(?:tests\/e2e\/)?([a-z0-9-]+\.spec\.ts)$/.exec(value);
  return m ? m[1] : null;
}
const safeLine = (value) => Number.isSafeInteger(value) && value > 0 && value <= 100_000 ? value : null;
const safeDuration = (value) => Number.isFinite(value) && value >= 0 && value <= LIMIT_MS ? Math.round(value) : null;
async function fixtureCatalog(root) {
  const files = new Map();
  const dir = join(root, 'tests', 'e2e');
  // Refuse a symlinked source directory or file instead of reading outside the checkout.
  if (await realpath(dir) !== dir) return files;
  for (const name of (await readdir(dir)).filter((n) => FILE_NAME.test(n)).slice(0, MAX_TESTS)) {
    const path = join(dir, name);
    const info = await lstat(path);
    if (info.isFile() && info.size <= 512 * 1024) files.set(name, await readFile(path, 'utf8'));
  }
  return files;
}
function titleFromSource(title, source) {
  if (typeof title !== 'string' || !title || title.length > 200 ||
      /[\x00-\x1f\x7f]/.test(title) || typeof source !== 'string' || /(?:https?:\/\/|file:\/\/|chrome-extension:\/\/|\/Users\/|\/home\/|[A-Za-z]:\\)/i.test(title)) return null;
  // Verify the full title is a literal in the static fixture source. Strings
  // from runtime pages, models or exception messages cannot supply names.
  for (const quote of ["'", '"', '`']) {
    const literal = quote + title.replaceAll('\\', '\\\\').replaceAll(quote, '\\' + quote) + quote;
    if (source.includes(literal)) return title;
  }
  return null;
}
function skipReason(file, annotations) {
  const descriptions = (Array.isArray(annotations) ? annotations : [])
    .filter((a) => a?.type === 'skip' || a?.type === 'fixme').map((a) => a.description).filter((x) => typeof x === 'string');
  // These reasons come from the fixture's declared skip conditions. Never
  // relay arbitrary annotation text (it could contain paths or credentials).
  if (file === 'local-model.spec.ts' && descriptions.some((d) => d.startsWith('port 11434 is in use'))) {
    return { code: 'mock_ollama_port_occupied', message: 'Port 11434 is occupied; the synthetic Ollama server cannot bind.' };
  }
  if (file === 'page-read.spec.ts' && descriptions.some((d) => d.startsWith('port 4191 is in use'))) {
    return { code: 'mock_page_read_port_occupied', message: 'Port 4191 is occupied; the synthetic page-read model cannot bind.' };
  }
  if (file === 'perf-session-tabs.spec.ts' && descriptions.some((d) => d.startsWith('Opt-in benchmark: set BENCH_E2E=1'))) {
    return { code: 'benchmark_opt_in_required', message: 'Optional benchmark requires BENCH_E2E=1 (npm run bench:tabs).' };
  }
  return { code: 'skip_reason_unavailable', message: 'Skipped; no recognized fixture skip reason was recorded.' };
}
function errorDiagnostic(error, status, file) {
  // Render only fixed diagnostic phrases and known matcher names. Neither the
  // raw message nor the expected/received payload, DOM, traceback or path leaves
  // the process. This includes messages disguised as model output.
  const message = typeof error?.message === 'string' ? error.message : '';
  const matcher = /\.(toBe|toEqual|toStrictEqual|toMatchObject|toMatch|toContain|toContainText|toHaveText|toHaveCount|toHaveValue|toHaveAttribute|toHaveURL|toHaveTitle|toBeVisible|toBeHidden|toBeEnabled|toBeDisabled|toBeChecked|toBeTruthy|toBeFalsy|toBeGreaterThan|toBeGreaterThanOrEqual|toBeLessThan|toBeLessThanOrEqual|toBeDefined|toBeUndefined|toBeNull|toHaveLength|toThrow|toBeAttached|toBeEmpty|toBeFocused|toBeCloseTo)\b/.exec(message)?.[1];
  const loc = error?.location;
  const fileMatches = typeof loc?.file === 'string' &&
    (loc.file === file || loc.file === 'tests/e2e/' + file || loc.file.endsWith('/tests/e2e/' + file));
  const stack = typeof error?.stack === 'string' ? error.stack : '';
  const stackLine = stack.match(new RegExp('(?:/tests/e2e/|\\b)' + file.replaceAll('.', '\\.') + ':(\\d+):\\d+'))?.[1];
  const line = fileMatches ? safeLine(loc.line) : safeLine(Number(stackLine));
  let code, summary;
  if (matcher) [code, summary] = ['assertion_failed', 'Playwright assertion ' + matcher + ' failed.'];
  else if (status === 'timedOut' || /timeout|timed out/i.test(message)) [code, summary] = ['timeout', 'Test or browser operation timed out.'];
  else if (/target page, context or browser has been closed|browser has been closed/i.test(message)) [code, summary] = ['browser_closed', 'Browser, context or page closed unexpectedly.'];
  else if (/EADDRINUSE|address already in use/i.test(message)) [code, summary] = ['port_occupied', 'A test listener could not bind its port.'];
  else if (/net::ERR_|ECONNREFUSED|ENOTFOUND/i.test(message)) [code, summary] = ['fixture_connection_error', 'A synthetic fixture connection failed.'];
  else if (status === 'interrupted') [code, summary] = ['interrupted', 'Test execution was interrupted.'];
  else [code, summary] = ['test_error', 'Test failed; detailed raw error text was withheld.'];
  return { code, message: summary, ...(line ? { line } : {}) };
}

export function summarizeTestDetails(report, catalog) {
  const tests = [];
  let malformed = false, visited = 0;
  const walk = (suite, depth = 0) => {
    if (!object(suite) || depth > 16 || ++visited > MAX_TESTS * 4) { malformed = true; return; }
    for (const spec of Array.isArray(suite.specs) ? suite.specs : []) {
      for (const t of Array.isArray(spec?.tests) ? spec.tests : []) {
        if (tests.length >= MAX_TESTS) { malformed = true; return; }
        const file = testFile(spec.file ?? suite.file);
        const line = safeLine(spec.line);
        if (!file || !catalog.has(file) || !line || !object(t) || !OUTCOMES.includes(t.status)) { malformed = true; continue; }
        const title = titleFromSource(spec.title, catalog.get(file));
        // The synthetic suite has one project; multiple generated tests may
        // share a declaration line. Distinguish them by the reporter traversal.
        const id = tests.length + 1;
        const attempts = [];
        if (!Array.isArray(t.results) || t.results.length > RETRY_LIMIT + 1 || (!t.results.length && t.status !== 'skipped')) malformed = true;
        for (const r of Array.isArray(t.results) ? t.results.slice(0, RETRY_LIMIT + 1) : []) {
          if (!object(r) || !ATTEMPT_STATUSES.includes(r.status)) { malformed = true; continue; }
          const durationMs = safeDuration(r.duration);
          if (durationMs === null) malformed = true;
          const attempt = { attempt: attempts.length + 1, status: r.status, durationMs };
          if (['failed', 'timedOut', 'interrupted'].includes(r.status)) {
            const err = (Array.isArray(r.errors) ? r.errors[0] : undefined) ?? r.error;
            attempt.error = errorDiagnostic(err, r.status, file);
          }
          attempts.push(attempt);
        }
        const row = { id, file: 'tests/e2e/' + file, line, title: title ?? file + ':' + line, outcome: t.status,
          durationMs: attempts.some((a) => a.durationMs === null) ? null : attempts.reduce((sum, a) => sum + a.durationMs, 0), attempts };
        if (t.status === 'skipped') row.skip = skipReason(file, [
          ...(Array.isArray(t.annotations) ? t.annotations : []),
          ...(Array.isArray(t.results) ? t.results.flatMap((r) => Array.isArray(r?.annotations) ? r.annotations : []) : []),
        ]);
        tests.push(row);
      }
    }
    for (const child of Array.isArray(suite.suites) ? suite.suites : []) walk(child, depth + 1);
  };
  if (!Array.isArray(report?.suites)) malformed = true;
  else for (const suite of report.suites) walk(suite);
  const totals = Object.fromEntries(OUTCOMES.map((outcome) => [outcome, tests.filter((t) => t.outcome === outcome).length]));
  const complete = !malformed && OUTCOMES.every((k) => totals[k] === report?.stats?.[k]);
  return { diagnosticsComplete: complete, retryLimit: RETRY_LIMIT, tests };
}

function safeProgress(value, catalog) {
  if (!object(value) || !count(value.total) || value.total > MAX_TESTS ||
      !count(value.testsFinished) || value.testsFinished > value.total ||
      !count(value.attemptsFinished) || value.attemptsFinished < value.testsFinished || value.attemptsFinished > value.total * (RETRY_LIMIT + 1)) return null;
  const safeTest = (row, finished = false) => {
    if (!object(row) || !FILE_NAME.test(row.file ?? '') || !catalog.has(row.file) ||
        !safeLine(row.line) || ![1, 2].includes(row.attempt)) return null;
    return { file: 'tests/e2e/' + row.file, line: row.line, attempt: row.attempt,
      ...(finished && { durationMs: safeDuration(row.durationMs), status: ATTEMPT_STATUSES.includes(row.status) ? row.status : 'unknown' }) };
  };
  return { phase: 'testing', total: value.total, testsFinished: value.testsFinished,
    attemptsFinished: value.attemptsFinished, elapsedMs: safeDuration(value.elapsedMs),
    current: safeTest(value.current), lastCompleted: safeTest(value.lastCompleted, true) };
}

/** Inherit only local runtime settings, never provider/API credential environment values. */
export function fixtureEnvironment(env, outputFile, fixturePort, progressFile) {
  const allowed = ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot',
    'LANG', 'LC_ALL', 'DISPLAY', 'XAUTHORITY', 'PLAYWRIGHT_BROWSERS_PATH'];
  return { ...Object.fromEntries(allowed.filter((k) => typeof env[k] === 'string').map((k) => [k, env[k]])),
    PLAYWRIGHT_JSON_OUTPUT_FILE: outputFile, CI: 'true',
    ...(fixturePort === undefined ? {} : { VITE_BIA_E2E_FIXTURE_PORT: String(fixturePort) }),
    ...(progressFile === undefined ? {} : { BIA_QA_PROGRESS_FILE: progressFile }) };
}

/** Pick an available loopback port, without inspecting, reusing or killing another server.
 * Playwright binds its own server later and refuses any collision (including a race).
 */
export function selectFixturePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close((error) => error ? reject(error) : resolvePort(port));
    });
  });
}

/** POSIX subprocess group: a timeout terminates the whole synthetic test job. */
export function runBounded(command, args, options, timeoutMs = LIMIT_MS, abortSignal) {
  return new Promise((resolveResult) => {
    if (abortSignal?.aborted) { resolveResult({ kind: 'cancelled' }); return; }
    let child;
    try { child = spawn(command, args, { ...options, detached: true, shell: false, stdio: 'ignore' }); }
    catch { resolveResult({ kind: 'spawn_error' }); return; }
    let termination;
    let settled = false;
    const signal = (name) => {
      if (child.pid) try { process.kill(-child.pid, name); } catch { /* already gone */ }
    };
    let forceTimer;
    const terminate = (kind) => {
      if (termination) return;
      termination = kind;
      signal('SIGTERM');
      forceTimer = setTimeout(() => signal('SIGKILL'), 5_000);
    };
    const timer = setTimeout(() => terminate('timeout'), timeoutMs);
    const onCancel = () => terminate('cancelled');
    abortSignal?.addEventListener('abort', onCancel, { once: true });
    const onTerminate = () => { signal('SIGTERM'); signal('SIGKILL'); };
    process.once('SIGTERM', onTerminate);
    process.once('SIGINT', onTerminate);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      if (termination) signal('SIGKILL');
      abortSignal?.removeEventListener('abort', onCancel);
      process.removeListener('SIGTERM', onTerminate);
      process.removeListener('SIGINT', onTerminate);
      resolveResult(result);
    };
    child.once('error', () => finish({ kind: 'spawn_error' }));
    child.once('close', (code) => finish(termination ? { kind: termination } :
      Number.isInteger(code) ? { kind: 'exit', code } : { kind: 'interrupted' }));
  });
}

export async function runFixtureSuite(root = ROOT, onProgress = () => {}, signal) {
  if (!['darwin', 'linux'].includes(process.platform)) return { state: 'error', reason: 'unsupported_host' };
  let lock, lockPath, dir, progressTimer;
  try {
    const canonical = await realpath(root);
    const key = createHash('sha256').update(canonical).digest('hex').slice(0, 24);
    lockPath = join(tmpdir(), 'bia-fixture-qa-' + key + '.lock');
    try { lock = await open(lockPath, 'wx', 0o600); }
    catch (error) { return { state: 'error', reason: error?.code === 'EEXIST' ? 'fixture_run_locked' : 'lock_unavailable' }; }
    dir = await mkdtemp(join(tmpdir(), 'bia-qa-'));
    const reportPath = join(dir, 'report.json');
    const progressPath = join(dir, 'progress.json');
    const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: canonical, encoding: 'utf8',
      timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] }).stdout?.trim();
    const tree = spawnSync('git', ['status', '--porcelain', '--untracked-files=normal'], {
      cwd: canonical, encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore']
    });
    const checkoutClean = tree.status === 0 ? tree.stdout.trim() === '' : null;
    const sha = /^[a-f0-9]{40}$/.test(revision ?? '') ? revision : null;
    const provenance = { revision: sha, checkoutClean };
    // The local OS selects the port; never take a port/origin from a client or the parent environment.
    let fixturePort;
    try { fixturePort = await selectFixturePort(); }
    catch { return { state: 'error', reason: 'fixture_port_unavailable', ...provenance }; }
    let catalog;
    try { catalog = await fixtureCatalog(canonical); }
    catch { catalog = new Map(); }
    onProgress({ phase: 'build_or_setup' });
    let reading = false, acceptProgress = true;
    progressTimer = setInterval(async () => {
      if (reading) return;
      reading = true;
      try {
        const info = await stat(progressPath);
        if (info.size > 8192 || !info.isFile()) return;
        const snapshot = safeProgress(JSON.parse(await readFile(progressPath, 'utf8')), catalog);
        if (snapshot && acceptProgress) onProgress(snapshot);
      } catch { /* preflight/build still in progress, or reporter unavailable */ }
      finally { reading = false; }
    }, 500);
    // Fixed command, bounded failure retry, reporters and output. No client arguments.
    const result = await runBounded('npm', ['run', 'test:e2e', '--', '--config=playwright.qa.config.ts', '--reporter=json,./qa-reporter.mjs', '--retries=' + RETRY_LIMIT, '--output=' + join(dir, 'results')],
      { cwd: canonical, env: fixtureEnvironment(process.env, reportPath, fixturePort, progressPath) }, LIMIT_MS, signal);
    acceptProgress = false;
    clearInterval(progressTimer);
    if (result.kind !== 'exit') return { state: 'error', reason: result.kind, ...provenance };
    try {
      const file = await stat(reportPath);
      if (!file.isFile() || file.size > MAX_REPORT) return { state: 'error', reason: 'invalid_report', ...provenance };
      const report = JSON.parse(await readFile(reportPath, 'utf8'));
      const aggregate = summarizeReport(report, result.code);
      const details = summarizeTestDetails(report, catalog);
      return { ...aggregate, ...details, ...provenance,
        ...(aggregate.state === 'passed' && !details.diagnosticsComplete && { state: 'error', reason: 'diagnostics_incomplete' }) };
    } catch { return { state: 'error', reason: 'report_missing_or_unreadable', exitCode: result.code, ...provenance }; }
  } catch { return { state: 'error', reason: 'fixture_setup_failed' }; }
  finally {
    clearInterval(progressTimer);
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    if (lock) {
      await lock.close().catch(() => {});
      await rm(lockPath, { force: true }).catch(() => {});
    }
  }
}

function toolResult(value, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError };
}

/** Per-process synthetic result only; no conversation IDs or prompts retained. */
export function createQaTools({ enabled = false, run = (progress, signal) => runFixtureSuite(ROOT, progress, signal) } = {}) {
  const requests = new Map();
  let latest;
  let active;
  const fail = (reason, state = 'error') => toolResult({ state, reason }, true);
  const view = (job) => job ? { ...job.status, requestId: job.id } : { state: 'idle' };
  return {
    list: () => TOOLS,
    call(name, args = {}) {
      if (!object(args) || Object.keys(args).some((key) => key !== 'requestId')) return fail('invalid_arguments');
      const id = Object.hasOwn(args, 'requestId') ? args.requestId : undefined;
      if (Object.hasOwn(args, 'requestId') && (typeof id !== 'string' || !requestIdPattern.test(id))) return fail('invalid_request_id');
      const existing = id === undefined ? undefined : requests.get(id);
      if (name === TOOLS[0].name) {
        if (id !== undefined && !existing) return fail('request_not_found');
        return toolResult({ ...view(existing ?? latest), fixtureRunsEnabled: enabled });
      }
      if (name === TOOLS[2].name) {
        if (!existing) return fail('request_not_found');
        if (active === existing) {
          existing.status = { state: 'cancelling' };
          existing.controller.abort();
        }
        return toolResult(view(existing));
      }
      if (name !== TOOLS[1].name) return fail('unknown_tool');
      if (!enabled) return fail('owner_enablement_required');
      if (existing) return toolResult(view(existing));
      if (active) return fail('already_running', 'running');
      // Keep every identity for this session. Evicting one would let a retry start it again.
      if (requests.size >= MAX_REQUEST_IDS) return fail('request_capacity_reached');
      if (latest) {
        const { tests, progress, ...summary } = latest.status;
        latest.status = summary;
      }
      const controller = new AbortController();
      const job = { id: id ?? randomUUID(), status: { state: 'running' }, controller };
      requests.set(job.id, job);
      latest = active = job;
      const finish = (status) => {
        job.status = controller.signal.aborted ? { state: 'cancelled' } : status;
        active = undefined;
      };
      Promise.resolve().then(() => controller.signal.aborted ? undefined : run((progress) => {
        if (active === job && !controller.signal.aborted) job.status = { state: 'running', progress };
      }, controller.signal)).then(finish, () => finish({ state: 'error', reason: 'fixture_runner_failed' }));
      return toolResult(view(job));
    },
  };
}

/** The private MCP client receives summary counts. Test locations stay in the local dashboard. */
function aggregateToolResult(result) {
  const value = result.structuredContent;
  const pick = (record, fields) => Object.fromEntries(fields.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]));
  const summary = pick(value, ['state', 'reason', 'requestId', 'fixtureRunsEnabled', 'durationMs', 'exitCode', 'globalErrors', 'diagnosticsComplete']);
  if (object(value.counts)) summary.counts = pick(value.counts, OUTCOMES);
  if (object(value.progress)) summary.progress = pick(value.progress, ['phase', 'total', 'testsFinished', 'attemptsFinished', 'elapsedMs']);
  return toolResult(summary, result.isError);
}

/** Minimal legacy MCP stdio JSON-RPC: no resources, prompts, sampling or browser tools. */
export function createRpc(tools, { stateless = false } = {}) {
  let initialized = stateless;
  return (request) => {
    if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
    }
    if (!Object.hasOwn(request, 'id')) return undefined; // notifications are never actions
    const id = request.id;
    const modern = request.method === 'server/discover' || request.params?._meta?.['io.modelcontextprotocol/protocolVersion'] === '2026-07-28';
    const identity = { 'io.modelcontextprotocol/serverInfo': { name: 'browser-intelligence-agent-qa', version: '0.2.0' } };
    const reply = (result) => ({ jsonrpc: '2.0', id, result: modern ?
      { ...result, resultType: 'complete', _meta: identity } : result });
    const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (!(typeof id === 'string' && id.length <= 128) && !Number.isSafeInteger(id)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request id' } };
    }
    if (request.method === 'server/discover') {
      initialized = true;
      return reply({ supportedVersions: ['2026-07-28', ...VERSIONS], capabilities: { tools: {} },
        ttlMs: 0, cacheScope: 'private' });
    }
    if (request.method === 'initialize') {
      const v = request.params?.protocolVersion;
      if (typeof v !== 'string') return error(-32602, 'Protocol version required');
      initialized = true;
      return reply({ protocolVersion: VERSIONS.includes(v) ? v : VERSIONS[0], capabilities: { tools: {} },
        serverInfo: { name: 'browser-intelligence-agent-qa', version: '0.2.0' } });
    }
    if (request.method === 'ping') return reply({});
    if (!initialized) return error(-32002, 'Initialize first');
    if (request.method === 'tools/list') return reply({ tools: tools.list(), ...(modern ? { ttlMs: 0, cacheScope: 'private' } : {}) });
    if (request.method === 'tools/call') {
      const p = request.params;
      if (!object(p) || typeof p.name !== 'string' || p.name.length > 100 || Object.keys(p).some((key) => !['name', 'arguments', '_meta'].includes(key))) {
        return error(-32602, 'Invalid tool parameters');
      }
      return reply(aggregateToolResult(tools.call(p.name, p.arguments)));
    }
    return error(-32601, 'Method not found');
  };
}

// A strictly loopback dashboard shares the MCP process's synthetic state.
// Exact Host + Origin and an unguessable same-origin token protect the start action.
export function createDashboard(tools, { mcpHttp = false } = {}) {
  const rpc = createRpc(tools, { stateless: true });
  const csrf = randomBytes(32).toString('hex');
  const nonce = randomBytes(16).toString('hex');
  const server = createServer((req, res) => {
    const port = server.address()?.port;
    const host = '127.0.0.1:' + port;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'nonce-" + nonce +
      "'; style-src 'nonce-" + nonce + "'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const send = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.headers.host !== host) return send(403, { error: 'host_refused' });
    if (req.url === '/mcp' && mcpHttp) {
      // Only the local tunnel/CLI transport: no browser origins, no GET SSE,
      // no cookies, no CORS, no session-specific state. Browser POSTs have an Origin.
      if (req.headers.origin || req.headers.cookie || req.headers['sec-fetch-site']) return send(403, { error: 'browser_origin_refused' });
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return send(405, { error: 'post_required' });
      }
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return send(415, { error: 'json_required' });
      }
      const protocol = req.headers['mcp-protocol-version'];
      if (protocol && ![...VERSIONS, '2026-07-28'].includes(protocol)) return send(400, { error: 'unsupported_protocol' });
      let size = 0, chunks = [], rejected = false;
      req.on('data', (chunk) => {
        if (rejected) return;
        size += chunk.length;
        if (size > MAX_REQUEST) {
          rejected = true; chunks = []; send(413, { error: 'request_too_large' });
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (rejected) return;
        let message;
        try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }); }
        if (protocol === '2026-07-28' && object(message) && object(message.params)) {
          message.params._meta = { ...message.params._meta, 'io.modelcontextprotocol/protocolVersion': protocol };
        } else if (protocol === '2026-07-28' && object(message)) {
          message.params = { _meta: { 'io.modelcontextprotocol/protocolVersion': protocol } };
        }
        const result = rpc(message);
        if (!result) { res.writeHead(202); res.end(); return; }
        send(200, result);
      });
      req.on('error', () => { if (!res.headersSent) send(400, { error: 'invalid_request' }); });
      return;
    }
    if (req.method === 'GET' && ['/api/status', '/api/report'].includes(req.url)) {
      if ((req.headers.origin && req.headers.origin !== 'http://' + host) ||
          ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) return send(403, { error: 'origin_refused' });
      const result = tools.call(TOOLS[0].name).structuredContent;
      if (req.url === '/api/report') {
        if (!['passed', 'failed', 'error', 'cancelled'].includes(result.state)) return send(409, { error: 'report_not_ready' });
        res.setHeader('Content-Disposition', 'attachment; filename="browser-agent-qa.json"');
      }
      return send(200, result);
    }
    if (req.method === 'POST' && req.url === '/api/start') {
      const provided = req.headers['x-bia-csrf'];
      const valid = typeof provided === 'string' && /^[a-f0-9]{64}$/.test(provided) &&
        timingSafeEqual(Buffer.from(provided), Buffer.from(csrf));
      if (req.headers.origin !== 'http://' + host || !valid || req.headers['transfer-encoding'] ||
          (req.headers['content-length'] && req.headers['content-length'] !== '0')) {
        return send(403, { error: 'origin_or_token_refused' });
      }
      const result = tools.call(TOOLS[1].name);
      return send(result.isError ? 409 : 202, result.structuredContent);
    }
    if (req.method !== 'GET' || req.url !== '/') return send(404, { error: 'not_found' });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Browser Intelligence Agent QA</title><style nonce="${nonce}">
:root{font:16px system-ui,sans-serif;color:#182035;background:#f5f7fa}body{max-width:840px;margin:60px auto;padding:0 24px}
main{background:white;border:1px solid #dce2eb;padding:30px;border-radius:14px}h1{margin-top:0;font-size:1.8rem}p{line-height:1.55}
button{font:inherit;padding:12px 18px;background:#2456bb;color:white;border:0;border-radius:8px;cursor:pointer}
button:disabled{background:#bac4d2;cursor:not-allowed}a{color:#2456bb}progress{width:100%;height:14px}pre{white-space:pre-wrap;background:#f2f5f9;padding:20px;border-radius:8px;overflow-wrap:anywhere}
small{color:#546078}</style></head><body><main><h1>Browser Intelligence Agent QA</h1>
<p>Run the isolated synthetic extension tests and review verified Playwright results and sanitized diagnostics. This dashboard never uses your signed-in Chrome profile.</p>
<button id="start" disabled>Run fixture test suite</button><p id="message" role="status"></p><h2>Verified test status</h2>
<pre id="status" aria-live="polite">Connecting…</pre>
<progress id="progress" hidden></progress><p id="progress-text" hidden></p>
<section id="diagnostics" hidden><h2>Failures and skipped tests</h2><pre id="issues"></pre>
<details><summary>All tests and attempt durations</summary><pre id="tests"></pre></details>
<p><a id="report" href="/api/report" download="browser-agent-qa.json">Download sanitized JSON report</a></p></section><small>Keep this local process running for ChatGPT MCP calls. No live browser tasks are exposed.</small></main>
<script nonce="${nonce}">const status=document.getElementById('status'),button=document.getElementById('start'),message=document.getElementById('message');
async function refresh(){try{const r=await fetch('/api/status',{cache:'no-store'});if(!r.ok)throw Error();const s=await r.json();
const {tests,...summary}=s; status.textContent=JSON.stringify(summary,null,2);button.disabled=!s.fixtureRunsEnabled||['running','cancelling'].includes(s.state);
const meter=document.getElementById('progress'), label=document.getElementById('progress-text'), diagnostics=document.getElementById('diagnostics');
meter.hidden=label.hidden=s.state!=='running'; if(s.state==='running'){const p=s.progress;
if(p?.total){meter.max=p.total;meter.value=p.testsFinished;label.textContent=p.testsFinished+' / '+p.total+' tests with completed attempts ('+p.attemptsFinished+' attempts finished)';}
else{meter.removeAttribute('value');label.textContent='Building extension and preparing fixtures…';}}
diagnostics.hidden=!['passed','failed','error','cancelled'].includes(s.state);
if(!diagnostics.hidden){document.getElementById('issues').textContent=JSON.stringify((tests||[]).filter(t=>t.outcome!=='expected'),null,2);
document.getElementById('tests').textContent=JSON.stringify(tests||[],null,2);}
}catch{status.textContent='QA service unavailable';button.disabled=true;}}
button.addEventListener('click',async()=>{button.disabled=true;message.textContent='Starting…';try{const r=await fetch('/api/start',{method:'POST',headers:{'x-bia-csrf':'${csrf}'}});const s=await r.json();
message.textContent=r.ok?'Fixture suite started':('Not started: '+(s.reason||s.error||'request rejected'));}catch{message.textContent='Unable to start';}await refresh();});
refresh();setInterval(refresh,1500);</script></body></html>`);
  });
  return server;
}

function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => !['--enable-fixture-runs', '--dashboard', '--mcp-http'].includes(arg)) || new Set(args).size !== args.length) {
    process.stderr.write('Usage: node qa-mcp.mjs [--enable-fixture-runs] [--dashboard] [--mcp-http]\n');
    process.exitCode = 2;
    return;
  }
  const tools = createQaTools({ enabled: args.includes('--enable-fixture-runs') });
  const rpc = createRpc(tools);
  let dashboard;
  if (args.includes('--dashboard') || args.includes('--mcp-http')) {
    dashboard = createDashboard(tools, { mcpHttp: args.includes('--mcp-http') });
    dashboard.on('error', () => { process.stderr.write('QA dashboard could not bind to the fixed loopback port.\n'); });
    dashboard.listen(9324, '127.0.0.1', () => process.stderr.write('QA dashboard: http://127.0.0.1:9324\n'));
  }
  const shutdown = () => { dashboard?.close(); process.stdin.destroy(); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  let chunks = [];
  let size = 0;
  let discarded = false;
  function receive(part) {
    if (discarded || !part.length) return;
    size += part.length;
    if (size > MAX_REQUEST) {
      discarded = true;
      chunks = [];
    } else chunks.push(part);
  }
  function finishLine() {
    let result;
    if (discarded) result = { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } };
    else if (size) {
      try { result = rpc(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { result = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }; }
    }
    chunks = [];
    size = 0;
    discarded = false;
    if (result) process.stdout.write(JSON.stringify(result) + '\n');
  }
  process.stdin.on('data', (chunk) => {
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      receive(chunk.subarray(start, end));
      finishLine();
      start = end + 1;
    }
    receive(chunk.subarray(start));
  });
  process.stdin.on('end', finishLine);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
