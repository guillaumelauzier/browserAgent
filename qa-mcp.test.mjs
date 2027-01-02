import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createQaTools, createRpc, createDashboard, fixtureEnvironment, summarizeReport, summarizeTestDetails, runBounded, runFixtureSuite, selectFixturePort } from './qa-mcp.mjs';

import QaProgressReporter from './qa-reporter.mjs';

const report = (overrides = {}, errors = []) => ({
  stats: { expected: 8, unexpected: 0, flaky: 0, skipped: 2, duration: 123, ...overrides },
  errors, suites: [{ title: 'SYNTHETIC_PRIVATE_CANARY', attachments: ['SYNTHETIC_PRIVATE_CANARY'] }],
});
const statusName = 'browser_agent_qa_status';
const startName = 'browser_agent_qa_start';
const cancelName = 'browser_agent_qa_cancel';
const firstId = 'c3cdf382-ade8-4ed0-98ba-03b28debbbee';
const secondId = 'b7cc4245-369a-4616-bca0-20d8d1b3dcca';
const tick = () => new Promise((res) => setImmediate(res));
const value = (r) => r.structuredContent;
test('report exposes only aggregate verified counts; never raw suites or error text', () => {
  assert.deepEqual(summarizeReport(report(), 0), {
    state: 'passed', counts: { expected: 8, unexpected: 0, flaky: 0, skipped: 2 },
    globalErrors: 0, durationMs: 123, exitCode: 0,
  });
  assert(!JSON.stringify(summarizeReport(report({}, ['SYNTHETIC_PRIVATE_CANARY']), 1)).includes('CANARY'));
});
test('unexpected outcomes, flaky results and nonzero exit never pass', () => {
  assert.equal(summarizeReport(report({ unexpected: 1 }), 0).state, 'failed');
  assert.equal(summarizeReport(report({ flaky: 1 }), 0).state, 'failed');
  assert.equal(summarizeReport(report(), 1).state, 'failed');
});
test('empty, global setup error and malformed reports never pass', () => {
  assert.equal(summarizeReport(report({ expected: 0 }), 0).state, 'error');
  assert.equal(summarizeReport(report({}, ['error']), 0).reason, 'global_setup_error');
  assert.equal(summarizeReport(report({ expected: 0 }), 0).reason, 'no_tests_executed');
  for (const [message, reason] of [
    ['E2E preflight: the pinned Playwright Chromium executable is missing or not executable. SYNTHETIC_PRIVATE_CANARY', 'chromium_missing'],
    ['http://127.0.0.1:4173/index.html is already used, SYNTHETIC_PRIVATE_CANARY', 'fixture_port_occupied'],
    ['SYNTHETIC_PRIVATE_CANARY', 'global_setup_error'],
  ]) {
    const result = summarizeReport(report({ expected: 0 }, [{ message, stack: 'SYNTHETIC_PRIVATE_CANARY' }]), 1);
    assert.equal(result.reason, reason);
    assert.equal(result.state, 'error');
    assert(!JSON.stringify(result).includes('CANARY'));
  }
  assert.equal(summarizeReport(report({ expected: -1 }), 0).reason, 'invalid_report');
  assert.equal(summarizeReport(null, 0).reason, 'invalid_report');
});
test('runtime excludes credentials, custom node args and report path overrides', () => {
  const env = fixtureEnvironment({ PATH: '/usr/bin', HOME: '/example', OPENAI_API_KEY: 'SYNTHETIC_PRIVATE_CANARY',
    NODE_OPTIONS: 'SYNTHETIC_PRIVATE_CANARY', PLAYWRIGHT_JSON_OUTPUT_FILE: 'wrong',
    VITE_BIA_E2E_FIXTURE_PORT: 'wrong', BIA_QA_PROGRESS_FILE: 'wrong' }, '/fixed.json', 49555, '/progress.json');
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/example', PLAYWRIGHT_JSON_OUTPUT_FILE: '/fixed.json', CI: 'true', VITE_BIA_E2E_FIXTURE_PORT: '49555', BIA_QA_PROGRESS_FILE: '/progress.json' });
});
test('disabled connector refuses tests without running anything', () => {
  let runs = 0;
  const tools = createQaTools({ run: () => { runs++; } });
  assert.equal(value(tools.call(statusName)).fixtureRunsEnabled, false);
  assert.equal(value(tools.call(startName)).reason, 'owner_enablement_required');
  assert.equal(runs, 0);
});
test('strict arguments reject arbitrary commands, paths, URLs and prompts', () => {
  const tools = createQaTools({ enabled: true, run: () => assert.fail('must not start') });
  for (const args of [{ command: 'anything' }, { path: '/' }, { url: 'https://example.com' }, { prompt: 'a task' }, null, []]) {
    assert.equal(value(tools.call(startName, args)).reason, 'invalid_arguments');
  }
  assert.equal(value(tools.call('execute_browser_action')).reason, 'unknown_tool');
});
test('one active synthetic run; status follows actual result', async () => {
  let done;
  const tools = createQaTools({ enabled: true, run: () => new Promise((res) => { done = res; }) });
  assert.equal(value(tools.call(startName)).state, 'running');
  assert.equal(value(tools.call(startName)).reason, 'already_running');
  await tick();
  done(summarizeReport(report(), 0));
  await tick();
  assert.equal(value(tools.call(statusName)).state, 'passed');
});
test('runner rejection produces fixed error, without exception data', async () => {
  const tools = createQaTools({ enabled: true, run: async () => { throw Error('SYNTHETIC_PRIVATE_CANARY'); } });
  tools.call(startName); await tick();
  assert.deepEqual(value(tools.call(statusName)), { state: 'error', reason: 'fixture_runner_failed', requestId: value(tools.call(statusName)).requestId, fixtureRunsEnabled: true });
});
test('request identity scopes status and makes start and cancellation replay safe', async () => {
  let complete;
  let runs = 0;
  let cancelled = 0;
  const tools = createQaTools({ enabled: true, run: (_progress, signal) => {
    runs++;
    signal.addEventListener('abort', () => { cancelled++; });
    return new Promise((resolve) => { complete = resolve; });
  } });
  assert.equal(value(tools.call(startName, { requestId: 'private text' })).reason, 'invalid_request_id');
  const first = { requestId: firstId };
  const second = { requestId: secondId };
  const opened = value(tools.call(startName, first));
  assert.deepEqual(value(tools.call(startName, first)), opened);
  await tick();
  assert.equal(runs, 1);
  assert.equal(value(tools.call(cancelName, second)).reason, 'request_not_found');
  assert.equal(value(tools.call(cancelName, first)).state, 'cancelling');
  assert.equal(value(tools.call(cancelName, first)).state, 'cancelling');
  assert.equal(cancelled, 1);
  assert.equal(value(tools.call(startName, second)).reason, 'already_running');
  complete(summarizeReport(report(), 0));
  await tick();
  assert.equal(value(tools.call(statusName, first)).state, 'cancelled');
  assert.equal(value(tools.call(startName, first)).state, 'cancelled');
  assert.equal(runs, 1);
  assert.equal(value(tools.call(startName, second)).state, 'running');
  await tick();
  complete(summarizeReport(report(), 0));
  await tick();
  assert.equal(value(tools.call(cancelName, second)).state, 'passed');
  assert.equal(value(tools.call(statusName, first)).state, 'cancelled');
});

test('RPC initializes, discovers only fixed tools, refuses unauthorized actions and ignores notifications', () => {
  const rpc = createRpc(createQaTools());
  const msg = (method, params = {}) => rpc({ jsonrpc: '2.0', id: 1, method, params });
  assert.equal(msg('tools/list').error.code, -32002);
  assert.equal(msg('initialize', { protocolVersion: '2025-11-25' }).result.protocolVersion, '2025-11-25');
  assert.deepEqual(msg('tools/list').result.tools.map((t) => t.name), [statusName, startName, cancelName]);
  assert.equal(msg('tools/call', { name: startName }).result.isError, true);
  assert.equal(msg('resources/read').error.code, -32601);
  assert.equal(rpc({ jsonrpc: '2.0', method: 'tools/call', params: { name: startName } }), undefined);
});
test('MCP returns only aggregate progress and results, including on terminal request replay', async () => {
  let finish;
  const tools = createQaTools({ enabled: true, run: (progress) => new Promise((resolve) => {
    progress({ phase: 'testing', total: 3, testsFinished: 1, attemptsFinished: 1, current: { file: 'tests/e2e/example.spec.ts', line: 12 } });
    finish = resolve;
  }) });
  const rpc = createRpc(tools);
  const args = { requestId: firstId };
  rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  const call = (name) => rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }).result;
  assert.equal(call(startName).structuredContent.state, 'running');
  await tick();
  assert.deepEqual(call(statusName).structuredContent.progress, { phase: 'testing', total: 3, testsFinished: 1, attemptsFinished: 1 });
  const details = [{ file: 'tests/e2e/example.spec.ts', line: 12, title: 'Synthetic detail' }];
  const aggregate = summarizeReport(report(), 0);
  finish({ ...aggregate, tests: details, diagnosticsComplete: true, revision: 'local-revision' });
  await tick();
  assert.deepEqual(tools.call(statusName, args).structuredContent.tests, details);
  for (const name of [statusName, startName, cancelName]) {
    const result = call(name);
    assert.deepEqual(result.structuredContent.counts, aggregate.counts);
    assert.equal(result.structuredContent.state, 'passed');
    assert.equal(result.structuredContent.requestId, firstId);
    assert.equal(result.structuredContent.diagnosticsComplete, true);
    assert.equal(result.isError, false);
    assert.doesNotMatch(JSON.stringify(result), /spec\.ts|Synthetic detail|local-revision/);
  }
});
test('bounded child returns timeout and a clean exit without forwarding output', { skip: process.platform === 'win32' }, async () => {
  assert.deepEqual(await runBounded(process.execPath, ['-e', 'console.log("SYNTHETIC_PRIVATE_CANARY")'], {}, 5000), { kind: 'exit', code: 0 });
  assert.deepEqual(await runBounded(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {}, 100), { kind: 'timeout' });
});
test('abort terminates the fixture subprocess before another run may start', { skip: process.platform === 'win32' }, async () => {
  const controller = new AbortController();
  const result = runBounded(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {}, 5000, controller.signal);
  controller.abort();
  assert.deepEqual(await result, { kind: 'cancelled' });
});

test('dashboard blocks wrong Host, cross-origin and missing tokens; accepts local explicit action', async () => {
  const tools = createQaTools({ enabled: true, run: async () => summarizeReport(report(), 0) });
  const server = createDashboard(tools);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port;
  const send = (method, path, headers = {}) => new Promise((resolve, reject) => {
    const req = request('http://' + host + path, { method, headers }, (res) => {
      let data = ''; res.setEncoding('utf8'); res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
    }); req.on('error', reject); req.end();
  });
  try {
    assert.equal((await send('GET', '/api/status', { Host: 'example.com' })).status, 403);
    assert.equal((await send('GET', '/api/report')).status, 409);
    assert.equal((await send('GET', '/api/report', { Origin: 'https://example.com' })).status, 403);
    assert.equal((await send('GET', '/api/status', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await send('POST', '/api/start', { Origin: 'http://' + host })).status, 403);
    const page = await send('GET', '/');
    assert.equal(page.status, 200);
    assert.equal(page.headers['x-frame-options'], 'DENY');
    const csrf = /'x-bia-csrf':'([a-f0-9]{64})'/.exec(page.body)[1];
    assert.equal((await send('POST', '/api/start', { Origin: 'https://example.com', 'x-bia-csrf': csrf })).status, 403);
    assert.equal((await send('POST', '/api/start', { Origin: 'http://' + host, 'x-bia-csrf': csrf })).status, 202);
    await tick();
    assert.equal(JSON.parse((await send('GET', '/api/status')).body).state, 'passed');
    assert.equal((await send('GET', '/api/start')).status, 404);
    const download = await send('GET', '/api/report');
    assert.equal(download.status, 200);
    assert.equal(download.headers['content-disposition'], 'attachment; filename="browser-agent-qa.json"');
    assert.deepEqual(JSON.parse(download.body), JSON.parse((await send('GET', '/api/status')).body));
  } finally { server.close(); await once(server, 'close'); }
});
test('actual stdio entry point emits only parseable protocol messages', async () => {
  const child = spawn(process.execPath, ['qa-mcp.mjs'], { cwd: new URL('.', import.meta.url), stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { out += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.stdin.end([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: statusName, arguments: {} } },
  ].map(JSON.stringify).join('\n') + '\n');
  const [code] = await once(child, 'close');
  assert.equal(code, 0); assert.equal(stderr, '');
  const rows = out.trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 3);
  assert.equal(rows[2].result.structuredContent.state, 'idle');
});
test('stdio discards oversized lines and resumes framing without echoing input', async () => {
  const child = spawn(process.execPath, ['qa-mcp.mjs'], { cwd: new URL('.', import.meta.url), stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { out += chunk; });
  child.stdin.write('x'.repeat(65 * 1024));
  child.stdin.end('CANARY\n' + JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  assert(!out.includes('CANARY'));
  const [error, ping] = out.trim().split('\n').map(JSON.parse);
  assert.equal(error.error.code, -32600);
  assert.deepEqual(ping.result, {});
});

test('optional loopback HTTP MCP supports independent conversations and rejects browser origins', async () => {
  const tools = createQaTools({ enabled: true, run: async () => summarizeReport(report(), 0) });
  const server = createDashboard(tools, { mcpHttp: true });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/mcp';
  const post = (payload, headers = {}) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(payload),
  });
  const msg = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });
  try {
    assert.equal((await fetch(url)).status, 405);
    assert.equal((await post(msg(1, 'tools/list'), { 'Sec-Fetch-Site': 'same-origin' })).status, 403);
    assert.equal((await post(msg(1, 'tools/list'), { Origin: 'https://example.com' })).status, 403);
    assert.equal((await post(msg(1, 'tools/list'), { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await post(msg(1, 'tools/list'), { 'MCP-Protocol-Version': 'unsupported' })).status, 400);
    const first = await (await post(msg(1, 'initialize', { protocolVersion: '2025-11-25' }))).json();
    assert.equal(first.result.protocolVersion, '2025-11-25');
    const second = await (await post(msg(2, 'server/discover'), { 'MCP-Protocol-Version': '2026-07-28' })).json();
    assert.equal(second.result.resultType, 'complete');
    assert(second.result.supportedVersions.includes('2026-07-28'));
    const list = await (await post(msg(3, 'tools/list'), { 'MCP-Protocol-Version': '2026-07-28' })).json();
    assert.equal(list.result.cacheScope, 'private');
    assert.equal(list.result.tools.length, 3);
    const start = await (await post(msg(4, 'tools/call', { name: startName, arguments: {} }))).json();
    assert.equal(start.result.structuredContent.state, 'running');
    await tick();
    const status = await (await post(msg(5, 'tools/call', { name: statusName, arguments: {} }))).json();
    assert.equal(status.result.structuredContent.state, 'passed');
    assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    assert.equal((await post(msg(6, 'tools/call', { name: startName, arguments: { prompt: 'x' } }))).status, 200);
    assert.equal((await post(msg(7, 'tools/list', { oversized: 'x'.repeat(70 * 1024) }))).status, 413);
  } finally { server.close(); await once(server, 'close'); }
});
test('fixture runner uses fixed command, real report file and cross-process lock; missing report never passes', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bia-qa-stub-'));
  const oldPath = process.env.PATH;
  try {
    // Local synthetic npm executable; no Playwright, real browser or network.
    const fake = join(dir, 'npm');
    await mkdir(join(dir, 'tests', 'e2e'), { recursive: true });
    await writeFile(join(dir, 'tests', 'e2e', 'stub.spec.ts'), "test('One', () => {});\ntest('Two', () => {});");
    const script = '#!' + process.execPath + '\n' + `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.length !== 7 || args.slice(0,6).join('|') !==
    'run|test:e2e|--|--config=playwright.qa.config.ts|--reporter=json,./qa-reporter.mjs|--retries=1') process.exit(9);
if (!args[6].startsWith('--output=')) process.exit(9);
const port = Number(process.env.VITE_BIA_E2E_FIXTURE_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) process.exit(9);
fs.writeFileSync(process.env.BIA_QA_PROGRESS_FILE, JSON.stringify({
  total: 2, testsFinished: 1, attemptsFinished: 1, elapsedMs: 10,
  current: { file: 'stub.spec.ts', line: 2, attempt: 1, secret: 'SYNTHETIC_PRIVATE_CANARY' },
  lastCompleted: { file: 'stub.spec.ts', line: 1, attempt: 1, status: 'passed', durationMs: 3 },
}));
setTimeout(() => fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE,
  JSON.stringify({ stats: { expected: 2, unexpected: 0, flaky: 0, skipped: 0, duration: 5 }, errors: [],
    suites: [{ file: 'stub.spec.ts', specs: ['One','Two'].map((title, i) => ({
      file: 'stub.spec.ts', line: i + 1, title, tests: [{status: 'expected', results: [{status:'passed', duration: 2}]}],
    })) }] })), 750);
`;
    await writeFile(fake, script, { mode: 0o700 });
    process.env.PATH = dir + ':' + oldPath;
    const progress = [];
    const results = await Promise.all([runFixtureSuite(dir, (p) => progress.push(p)), runFixtureSuite(dir, (p) => progress.push(p))]);
    assert.equal(results.filter((r) => r.reason === 'fixture_run_locked').length, 1);
    const passed = results.find((r) => r.state === 'passed');
    assert.equal(passed.counts.expected, 2);
    assert.equal(passed.diagnosticsComplete, true);
    assert.deepEqual(passed.tests.map((t) => t.title), ['One', 'Two']);
    assert(progress.some((p) => p.testsFinished === 1 && p.total === 2 && p.lastCompleted.durationMs === 3));
    assert(!JSON.stringify(progress).includes('CANARY'));
    await writeFile(fake, '#!' + process.execPath + '\nprocess.exit(0);\n', { mode: 0o700 });
    assert.equal((await runFixtureSuite(dir)).reason, 'report_missing_or_unreadable');
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a real synthetic fixture server uses an independent port while another listener remains untouched', { timeout: 10000 }, async () => {
  let requests = 0;
  const occupied = createServer((_req, res) => { requests++; res.end('unrelated listener'); });
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  let child, closed;
  try {
    const oldPort = occupied.address().port;
    const port = await selectFixturePort();
    assert.notEqual(port, oldPort);
    child = spawn(process.execPath, ['tests/e2e/server.mjs'], {
      cwd: new URL('.', import.meta.url),
      env: { ...fixtureEnvironment(process.env, '/unused.json', port), PORT: String(port) },
      stdio: 'ignore',
    });
    closed = once(child, 'close');
    const origin = 'http://127.0.0.1:' + port;
    let frames;
    for (let i = 0; i < 40; i++) {
      try {
        const response = await fetch(origin + '/frames.html', { signal: AbortSignal.timeout(200) });
        if (response.ok) { frames = await response.text(); break; }
      } catch { /* wait for owned fixture process to listen */ }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(frames, 'owned fixture server must start');
    assert(frames.includes('http://localhost:' + port + '/frame-widget.html'));
    assert(frames.includes('http://bia-ungranted.test:' + port + '/frame-ad.html'));
    assert(!frames.includes('__BIA_FIXTURE_'));
    assert.equal((await fetch(origin + '/mock-chat/chatgpt/c/coord-e2e-0001')).status, 200);
    assert.equal(requests, 0, 'the other process was never contacted');
    assert(occupied.listening);
    assert.equal(await (await fetch('http://127.0.0.1:' + oldPort)).text(), 'unrelated listener');
  } finally {
    if (child) { child.kill(); await closed; }
    occupied.closeAllConnections();
    await new Promise((resolve) => occupied.close(resolve));
  }
});

test('test diagnostics reconcile outcomes, retry attempts, source names and allowlisted skip reasons', () => {
  const catalog = new Map([
    ['local-model.spec.ts', "test('Mock Ollama', () => {});"],
    ['page-read.spec.ts', "test('Page read', () => {});"],
    ['perf-session-tabs.spec.ts', "test('Benchmark', () => {});"],
    ['stub.spec.ts', "test('Failing test', () => {}); test('Flaky test', () => {}); test('Pass', () => {});"],
  ]);
  const spec = (file, title, status, results, annotations = []) => ({
    file, title, line: 12, tests: [{ status, results, annotations }],
  });
  const failure = { status: 'failed', duration: 24, error: {
    message: 'expect(x).toBe(3) received SYNTHETIC_PRIVATE_CANARY',
    stack: 'Error: SYNTHETIC_PRIVATE_CANARY\n at /Users/private/tests/e2e/stub.spec.ts:19:5',
  }, attachments: [{ path: '/Users/private/SYNTHETIC_PRIVATE_CANARY' }] };
  const rows = [
    spec('stub.spec.ts', 'Failing test', 'unexpected', [failure, failure]),
    spec('stub.spec.ts', 'Flaky test', 'flaky', [failure, { status: 'passed', duration: 4.4 }]),
    spec('stub.spec.ts', 'Pass', 'expected', [{ status: 'passed', duration: 2 }]),
    spec('local-model.spec.ts', 'Mock Ollama', 'skipped', [{ status: 'skipped', duration: 0 }],
      [{ type: 'skip', description: 'port 11434 is in use SYNTHETIC_PRIVATE_CANARY' }]),
    spec('page-read.spec.ts', 'Page read', 'skipped', [], [{ type: 'skip', description: 'port 4191 is in use' }]),
    spec('perf-session-tabs.spec.ts', 'Benchmark', 'skipped', [], [{ type: 'skip', description: 'Opt-in benchmark: set BENCH_E2E=1' }]),
    spec('stub.spec.ts', 'SYNTHETIC_PRIVATE_CANARY', 'skipped', [], [{ type: 'skip', description: 'SYNTHETIC_PRIVATE_CANARY' }]),
  ];
  const json = { stats: { expected: 1, unexpected: 1, flaky: 1, skipped: 4, duration: 100 }, errors: [],
    suites: [{ suites: [{ specs: rows }] }] };
  const result = summarizeTestDetails(json, catalog);
  assert.equal(result.diagnosticsComplete, true);
  assert.equal(result.retryLimit, 1);
  assert.deepEqual(result.tests[0].attempts[0].error, {
    code: 'assertion_failed', message: 'Playwright assertion toBe failed.', line: 19,
  });
  assert.equal(result.tests[0].durationMs, 48);
  assert.equal(result.tests[1].attempts[1].status, 'passed');
  assert.deepEqual(result.tests.slice(3).map((t) => t.skip.code), [
    'mock_ollama_port_occupied', 'mock_page_read_port_occupied', 'benchmark_opt_in_required', 'skip_reason_unavailable',
  ]);
  assert.equal(result.tests[6].title, 'stub.spec.ts:12');
  assert(!JSON.stringify(result).includes('CANARY'));
  assert(!JSON.stringify(result).includes('/Users/private'));
  assert.equal(summarizeTestDetails({ ...json, stats: { ...json.stats, skipped: 5 } }, catalog).diagnosticsComplete, false);
  assert.equal(summarizeTestDetails({ ...json, suites: [] }, catalog).diagnosticsComplete, false);
});

test('reporter produces bounded live snapshots for retry attempts without raw data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bia-progress-test-'));
  const old = process.env.BIA_QA_PROGRESS_FILE;
  try {
    const path = join(dir, 'progress.json');
    process.env.BIA_QA_PROGRESS_FILE = path;
    const reporter = new QaProgressReporter();
    const fixture = { id: 'SYNTHETIC_PRIVATE_CANARY', title: 'SYNTHETIC_PRIVATE_CANARY',
      location: { file: '/Users/private/tests/e2e/stub.spec.ts', line: 44 } };
    reporter.onBegin({}, { allTests: () => [fixture] });
    reporter.onTestBegin(fixture, { retry: 0 });
    let snapshot = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(snapshot.current, { file: 'stub.spec.ts', line: 44, attempt: 1 });
    reporter.onTestEnd(fixture, { retry: 0, status: 'failed', duration: 30, errors: ['SYNTHETIC_PRIVATE_CANARY'] });
    reporter.onTestBegin(fixture, { retry: 1 });
    reporter.onTestEnd(fixture, { retry: 1, status: 'passed', duration: 12 });
    reporter.onEnd();
    snapshot = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(snapshot.total, 1);
    assert.equal(snapshot.testsFinished, 1);
    assert.equal(snapshot.attemptsFinished, 2);
    assert.equal(snapshot.lastCompleted.attempt, 2);
    assert.equal(snapshot.lastCompleted.durationMs, 12);
    assert(!JSON.stringify(snapshot).includes('CANARY'));
    assert(!JSON.stringify(snapshot).includes('/Users/private'));
  } finally {
    if (old === undefined) delete process.env.BIA_QA_PROGRESS_FILE; else process.env.BIA_QA_PROGRESS_FILE = old;
    await rm(dir, { recursive: true, force: true });
  }
});

test('CI failure annotations expose only the allowlisted test location and status', (t) => {
  const savedActions = process.env.GITHUB_ACTIONS;
  const savedProgress = process.env.BIA_QA_PROGRESS_FILE;
  const log = t.mock.method(console, 'log', () => undefined);
  try {
    process.env.GITHUB_ACTIONS = 'true';
    delete process.env.BIA_QA_PROGRESS_FILE;
    const reporter = new QaProgressReporter();
    const target = { id: 'private-test-id', expectedStatus: 'passed', location: { file: '/private/stub.spec.ts', line: 42 } };
    const failed = { status: 'failed', errors: ['private failure text'] };
    reporter.onTestEnd(target, failed);
    reporter.onTestEnd({ ...target, expectedStatus: 'failed' }, failed);
    reporter.onTestEnd({ ...target, location: { file: '/private/unsafe name.spec.ts', line: 42 } }, failed);
    assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[
      '::error file=tests/e2e/stub.spec.ts,line=42,title=Synthetic browser test failed::stub.spec.ts:42',
    ]]);
  } finally {
    if (savedActions === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = savedActions;
    if (savedProgress !== undefined) process.env.BIA_QA_PROGRESS_FILE = savedProgress;
  }
});

// Exercise the actual pinned Playwright JSON reporter (no browser or network).
// In dependency-free source-only checkouts this one contract test is skipped.
const requireFromHere = createRequire(import.meta.url);
let playwrightEntry, playwrightCli;
try {
  playwrightEntry = requireFromHere.resolve('@playwright/test');
  playwrightCli = join(dirname(requireFromHere.resolve('@playwright/test/package.json')), 'cli.js');
} catch { /* npm ci supplies these in a complete checkout */ }
test('real Playwright JSON and progress reporter contract: failed, flaky and skipped tests', {
  skip: playwrightCli ? false : 'install pinned Playwright with npm ci', timeout: 60_000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bia-qa-contract-'));
  try {
    const testDir = join(dir, 'tests', 'e2e');
    await mkdir(testDir, { recursive: true });
    const source = "const { test, expect } = require(" + JSON.stringify(playwrightEntry) + ");\n" +
      "test('Pass', () => expect(1).toBe(1));\n" +
      "test('Permanent failure', () => expect(1).toBe(2));\n" +
      "test('Retry passes', ({}, info) => expect(info.retry).toBe(1));\n" +
      "test('Runtime skip', () => { test.skip(true, 'port 11434 is in use'); });\n" +
      "test('Static skip', () => {});\n";
    await writeFile(join(testDir, 'local-model.spec.ts'), source.replace("test('Static skip'", "test.skip('Static skip'"));
    await writeFile(join(dir, 'playwright.config.cjs'), "module.exports = { testDir: './tests/e2e', workers: 1 };");
    const reportPath = join(dir, 'report.json'), progressPath = join(dir, 'progress.json');
    const reporterPath = fileURLToPath(new URL('./qa-reporter.mjs', import.meta.url));
    const run = await runBounded(process.execPath, [playwrightCli, 'test', '--config=playwright.config.cjs',
      '--retries=1', '--reporter=json,' + reporterPath], { cwd: dir,
      env: fixtureEnvironment(process.env, reportPath, undefined, progressPath) }, 50_000);
    assert.deepEqual(run, { kind: 'exit', code: 1 });
    const raw = JSON.parse(await readFile(reportPath, 'utf8'));
    const details = summarizeTestDetails(raw, new Map([['local-model.spec.ts', source]]));
    assert.deepEqual(summarizeReport(raw, run.code).counts, { expected: 1, unexpected: 1, flaky: 1, skipped: 2 });
    assert.equal(details.diagnosticsComplete, true);
    const byTitle = Object.fromEntries(details.tests.map((t) => [t.title, t]));
    assert.equal(byTitle['Permanent failure'].attempts.length, 2);
    assert.equal(byTitle['Retry passes'].attempts[1].status, 'passed');
    assert.equal(byTitle['Runtime skip'].skip.code, 'mock_ollama_port_occupied');
    assert.equal(byTitle['Static skip'].outcome, 'skipped');
    const progress = JSON.parse(await readFile(progressPath, 'utf8'));
    assert.equal(progress.total, 5);
    assert.equal(progress.testsFinished, 5);
    assert.equal(progress.attemptsFinished, 7);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
