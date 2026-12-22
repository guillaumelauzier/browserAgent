import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createQaTools, createRpc, createDashboard, fixtureEnvironment, summarizeReport, runBounded, runFixtureSuite, selectFixturePort } from './qa-mcp.mjs';

const report = (overrides = {}, errors = []) => ({
  stats: { expected: 8, unexpected: 0, flaky: 0, skipped: 2, duration: 123, ...overrides },
  errors, suites: [{ title: 'SYNTHETIC_PRIVATE_CANARY', attachments: ['SYNTHETIC_PRIVATE_CANARY'] }],
});
const statusName = 'browser_agent_qa_status';
const startName = 'browser_agent_qa_start';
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
    VITE_BIA_E2E_FIXTURE_PORT: 'wrong' }, '/fixed.json', 49555);
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/example', PLAYWRIGHT_JSON_OUTPUT_FILE: '/fixed.json', CI: 'true', VITE_BIA_E2E_FIXTURE_PORT: '49555' });
});
test('disabled connector refuses tests without running anything', () => {
  let runs = 0;
  const tools = createQaTools({ run: () => { runs++; } });
  assert.equal(value(tools.call(statusName)).fixtureRunsEnabled, false);
  assert.equal(value(tools.call(startName)).reason, 'owner_enablement_required');
  assert.equal(runs, 0);
});
test('strict empty arguments reject arbitrary commands, paths, URLs and prompts', () => {
  const tools = createQaTools({ enabled: true, run: () => assert.fail('must not start') });
  for (const args of [{ command: 'anything' }, { path: '/' }, { url: 'https://example.com' }, { prompt: 'a task' }, null, []]) {
    assert.equal(value(tools.call(startName, args)).reason, 'no_arguments_allowed');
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
  assert.deepEqual(value(tools.call(statusName)), { state: 'error', reason: 'fixture_runner_failed', fixtureRunsEnabled: true });
});
test('RPC initializes, discovers only fixed tools, refuses unauthorized actions and ignores notifications', () => {
  const rpc = createRpc(createQaTools());
  const msg = (method, params = {}) => rpc({ jsonrpc: '2.0', id: 1, method, params });
  assert.equal(msg('tools/list').error.code, -32002);
  assert.equal(msg('initialize', { protocolVersion: '2025-11-25' }).result.protocolVersion, '2025-11-25');
  assert.deepEqual(msg('tools/list').result.tools.map((t) => t.name), [statusName, startName]);
  assert.equal(msg('tools/call', { name: startName }).result.isError, true);
  assert.equal(msg('resources/read').error.code, -32601);
  assert.equal(rpc({ jsonrpc: '2.0', method: 'tools/call', params: { name: startName } }), undefined);
});
test('bounded child returns timeout and a clean exit without forwarding output', { skip: process.platform === 'win32' }, async () => {
  assert.deepEqual(await runBounded(process.execPath, ['-e', 'console.log("SYNTHETIC_PRIVATE_CANARY")'], {}, 5000), { kind: 'exit', code: 0 });
  assert.deepEqual(await runBounded(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {}, 100), { kind: 'timeout' });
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
    assert.equal(list.result.tools.length, 2);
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
    const script = '#!' + process.execPath + '\n' + `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.length !== 6 || args.slice(0,5).join('|') !==
    'run|test:e2e|--|--config=playwright.qa.config.ts|--reporter=json') process.exit(9);
if (!args[5].startsWith('--output=')) process.exit(9);
const port = Number(process.env.VITE_BIA_E2E_FIXTURE_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) process.exit(9);
setTimeout(() => fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE,
  JSON.stringify({ stats: { expected: 2, unexpected: 0, flaky: 0, skipped: 0, duration: 5 }, errors: [] })), 150);
`;
    await writeFile(fake, script, { mode: 0o700 });
    process.env.PATH = dir + ':' + oldPath;
    const results = await Promise.all([runFixtureSuite(dir), runFixtureSuite(dir)]);
    assert.equal(results.filter((r) => r.reason === 'fixture_run_locked').length, 1);
    assert.equal(results.find((r) => r.state === 'passed').counts.expected, 2);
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
