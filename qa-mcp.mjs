// Local, dependency-free MCP stdio endpoint. Synthetic E2E only.
// No extension messages, browser-profile access, arbitrary commands or HTTP listener.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, open, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const LIMIT_MS = 20 * 60_000;
const MAX_REPORT = 32 * 1024 * 1024;
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const EMPTY_SCHEMA = { type: 'object', properties: {}, additionalProperties: false };
const TOOLS = [
  { name: 'browser_agent_qa_status', description: 'Read aggregate synthetic Browser Intelligence Agent E2E status; never reads a live browser or raw test logs.',
    inputSchema: EMPTY_SCHEMA, annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'browser_agent_qa_start', description: 'Start the fixed local synthetic Playwright extension suite. Requires owner enabling fixture runs on this MCP process. Poll browser_agent_qa_status afterwards. No arbitrary prompts or live browser access.',
    inputSchema: EMPTY_SCHEMA, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
];
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const count = (v) => Number.isSafeInteger(v) && v >= 0;

/** Allowlist numeric fields; never transmit reporter sections, errors, URLs or attachments. */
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

/** Inherit only local runtime settings, never provider/API credential environment values. */
export function fixtureEnvironment(env, outputFile, fixturePort) {
  const allowed = ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot',
    'LANG', 'LC_ALL', 'DISPLAY', 'XAUTHORITY', 'PLAYWRIGHT_BROWSERS_PATH'];
  return { ...Object.fromEntries(allowed.filter((k) => typeof env[k] === 'string').map((k) => [k, env[k]])),
    PLAYWRIGHT_JSON_OUTPUT_FILE: outputFile, CI: 'true',
    ...(fixturePort === undefined ? {} : { VITE_BIA_E2E_FIXTURE_PORT: String(fixturePort) }) };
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
export function runBounded(command, args, options, timeoutMs = LIMIT_MS) {
  return new Promise((resolveResult) => {
    let child;
    try { child = spawn(command, args, { ...options, detached: true, shell: false, stdio: 'ignore' }); }
    catch { resolveResult({ kind: 'spawn_error' }); return; }
    let expired = false;
    let settled = false;
    const signal = (name) => {
      if (child.pid) try { process.kill(-child.pid, name); } catch { /* already gone */ }
    };
    let forceTimer;
    const timer = setTimeout(() => {
      expired = true;
      signal('SIGTERM');
      forceTimer = setTimeout(() => signal('SIGKILL'), 5_000);
    }, timeoutMs);
    const onTerminate = () => { signal('SIGTERM'); signal('SIGKILL'); };
    process.once('SIGTERM', onTerminate);
    process.once('SIGINT', onTerminate);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      if (expired) signal('SIGKILL');
      process.removeListener('SIGTERM', onTerminate);
      process.removeListener('SIGINT', onTerminate);
      resolveResult(result);
    };
    child.once('error', () => finish({ kind: 'spawn_error' }));
    child.once('close', (code) => finish(expired ? { kind: 'timeout' } :
      Number.isInteger(code) ? { kind: 'exit', code } : { kind: 'interrupted' }));
  });
}

export async function runFixtureSuite(root = ROOT) {
  if (!['darwin', 'linux'].includes(process.platform)) return { state: 'error', reason: 'unsupported_host' };
  let lock, lockPath, dir;
  try {
    const canonical = await realpath(root);
    const key = createHash('sha256').update(canonical).digest('hex').slice(0, 24);
    lockPath = join(tmpdir(), 'bia-fixture-qa-' + key + '.lock');
    try { lock = await open(lockPath, 'wx', 0o600); }
    catch (error) { return { state: 'error', reason: error?.code === 'EEXIST' ? 'fixture_run_locked' : 'lock_unavailable' }; }
    dir = await mkdtemp(join(tmpdir(), 'bia-qa-'));
    const reportPath = join(dir, 'report.json');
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
    // Fixed command, reporter, output and checkout. No arguments from the MCP client.
    const result = await runBounded('npm', ['run', 'test:e2e', '--', '--config=playwright.qa.config.ts', '--reporter=json', '--output=' + join(dir, 'results')],
      { cwd: canonical, env: fixtureEnvironment(process.env, reportPath, fixturePort) });
    if (result.kind !== 'exit') return { state: 'error', reason: result.kind, ...provenance };
    try {
      const file = await stat(reportPath);
      if (!file.isFile() || file.size > MAX_REPORT) return { state: 'error', reason: 'invalid_report', ...provenance };
      const report = JSON.parse(await readFile(reportPath, 'utf8'));
      return { ...summarizeReport(report, result.code), ...provenance };
    } catch { return { state: 'error', reason: 'report_missing_or_unreadable', exitCode: result.code, ...provenance }; }
  } catch { return { state: 'error', reason: 'fixture_setup_failed' }; }
  finally {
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
export function createQaTools({ enabled = false, run = runFixtureSuite } = {}) {
  let status = { state: 'idle' };
  let active = false;
  return {
    list: () => TOOLS,
    call(name, args = {}) {
      if (!object(args) || Object.keys(args).length) return toolResult({ state: 'error', reason: 'no_arguments_allowed' }, true);
      if (name === TOOLS[0].name) return toolResult({ ...status, fixtureRunsEnabled: enabled });
      if (name !== TOOLS[1].name) return toolResult({ state: 'error', reason: 'unknown_tool' }, true);
      if (!enabled) return toolResult({ state: 'error', reason: 'owner_enablement_required' }, true);
      if (active) return toolResult({ state: 'running', reason: 'already_running' }, true);
      active = true;
      status = { state: 'running' };
      Promise.resolve().then(run).then((next) => { status = next; },
        () => { status = { state: 'error', reason: 'fixture_runner_failed' }; }).finally(() => { active = false; });
      return toolResult(status);
    },
  };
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
    const identity = { 'io.modelcontextprotocol/serverInfo': { name: 'browser-intelligence-agent-qa', version: '0.1.0' } };
    const reply = (result) => ({ jsonrpc: '2.0', id, result: modern ?
      { ...result, resultType: 'complete', _meta: identity } : result });
    const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (typeof id !== 'string' && typeof id !== 'number') return error(-32600, 'Invalid request id');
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
        serverInfo: { name: 'browser-intelligence-agent-qa', version: '0.1.0' } });
    }
    if (request.method === 'ping') return reply({});
    if (!initialized) return error(-32002, 'Initialize first');
    if (request.method === 'tools/list') return reply({ tools: tools.list(), ...(modern ? { ttlMs: 0, cacheScope: 'private' } : {}) });
    if (request.method === 'tools/call') {
      const p = request.params;
      if (!object(p) || typeof p.name !== 'string') return error(-32602, 'Tool name required');
      return reply(tools.call(p.name, p.arguments));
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
      if (req.headers.origin || req.headers.cookie) return send(403, { error: 'browser_origin_refused' });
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
        if (size > 64 * 1024) {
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
    if (req.method === 'GET' && req.url === '/api/status') {
      return send(200, tools.call(TOOLS[0].name).structuredContent);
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
button:disabled{background:#bac4d2;cursor:not-allowed}pre{white-space:pre-wrap;background:#f2f5f9;padding:20px;border-radius:8px;overflow-wrap:anywhere}
small{color:#546078}</style></head><body><main><h1>Browser Intelligence Agent QA</h1>
<p>Run the isolated synthetic extension tests and review aggregate Playwright results. This dashboard never uses your signed-in Chrome profile.</p>
<button id="start" disabled>Run fixture test suite</button><p id="message" role="status"></p><h2>Verified test status</h2>
<pre id="status" aria-live="polite">Connecting…</pre><small>Keep this local process running for ChatGPT MCP calls. No live browser tasks are exposed.</small></main>
<script nonce="${nonce}">const status=document.getElementById('status'),button=document.getElementById('start'),message=document.getElementById('message');
async function refresh(){try{const r=await fetch('/api/status',{cache:'no-store'});if(!r.ok)throw Error();const s=await r.json();
status.textContent=JSON.stringify(s,null,2);button.disabled=!s.fixtureRunsEnabled||s.state==='running';}catch{status.textContent='QA service unavailable';button.disabled=true;}}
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
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  lines.on('line', (line) => {
    let result;
    if (Buffer.byteLength(line) > 64 * 1024) {
      result = { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } };
    } else {
      try { result = rpc(JSON.parse(line)); }
      catch { result = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }; }
    }
    if (result) process.stdout.write(JSON.stringify(result) + '\n');
  });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
