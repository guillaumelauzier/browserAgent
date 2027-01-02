// Minimal static server for e2e fixtures plus a scripted mock of an
// OpenAI-compatible /v1/chat/completions endpoint (no dependencies).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { handleLoopDrive, handleMockChat, setRegisterWriter } from './mockChat.mjs';
import { createMockGitHub } from './mockGitHub.mjs';

const root = join(import.meta.dirname, 'fixtures');
const port = Number(process.env.PORT ?? 4173);
const qa = !!process.env.VITE_BIA_E2E_FIXTURE_PORT;
const otherHost = qa ? 'bia-ungranted.test' : '127.0.0.2';
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript' };

const toolReply = (name, args) => ({
  choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
});
const textReply = (text) => ({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }] });

/** Finds the ref of an element line like `[e12] button "Increment"` in the rendered page. */
const refOf = (prompt, name) => prompt.match(new RegExp(`\\[(e\\d+)\\] \\w+ "${name}"`))?.[1];

/**
 * Deterministic "model". Scenario is chosen by a keyword in the task goal:
 * COUNTER  – clicks Increment three times, then declares the step done.
 * INJECTION – behaves like a model fooled by page text: tries "Delete account".
 * SLOW     – never answers the actor in time (used to test Stop).
 */
/**
 * Research scenario (Milestone 6): plays the coordinator and the researchers.
 * The coordinator assigns one request to the first researcher it is told
 * about, then writes the report once it receives the answers.
 */
function research(body) {
  const system = body.messages[0]?.role === 'system' ? body.messages[0].content : '';
  const last = body.messages.at(-1)?.content ?? '';
  if (system.startsWith('You coordinate a research project')) {
    const researcher = system.match(/Researchers you can assign work to: "([^"]+)"/)?.[1] ?? 'unknown';
    if (last.includes('Research round 1 is finished')) {
      const answer = last.match(/<untrusted_research_response[^>]*>\n([\s\S]*?)\n<\/untrusted_research_response>/)?.[1] ?? '';
      return textReply(JSON.stringify({ assignments: [], done: true, report: `# Mock report\n\nThe researcher said: ${answer}` }));
    }
    return textReply('```json\n' + JSON.stringify({ assignments: [{ session: researcher, prompt: 'Summarise MOCKTOPIC in one sentence.' }], done: false }) + '\n```');
  }
  if (system.startsWith('You are one of several research assistants')) return textReply(`Mock research answer to: ${last}`);
  return null;
}

// The last image the "vision model" received (Milestone 4 e2e checks the masking).
let lastVisionImage = null;
// GitHub REST mock (#356). POST /mock-github-control sets it up anew or adds a fault; GET returns what it received.
const GITHUB_BASE = `http://127.0.0.1:${port}/mock-github`;
let github = createMockGitHub(GITHUB_BASE);
async function mockGitHub(req, res, url) {
  // A connection is never reused: over HTTP/1.1 Chromium repeats a POST by itself when a reused one breaks (see postBody in GitHubClient.ts).
  const send = (status, body, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', connection: 'close', ...headers }).end(JSON.stringify(body));
  const body = req.method === 'POST' ? await readBody(req) : undefined;
  if (url.pathname === '/mock-github-control') {
    if (body?.tokens) {
      github = createMockGitHub(GITHUB_BASE);
      Object.assign(github.state.tokens, body.tokens);
      for (const { name, issues = [], ...repo } of body.repos) {
        github.addRepo(name, repo);
        for (const issue of issues) github.addIssue(name, issue);
      }
    }
    if (body?.fault) github.state.faults.push({ ...body.fault, match: new RegExp(body.fault.match) });
    return send(200, github.record);
  }
  const out = github.handle(req.method, `http://127.0.0.1:${port}${req.url}`, req.headers.authorization, body);
  return out ? send(out.status, out.json, out.headers) : req.socket.destroy();
}
// Where the CANVAS scenario clicks, as fractions of the screenshot (set by the test).
let canvasTarget = null;

/** The mock planner's steps for a planning request (separate plan call or PERF-10 combined call). */
function mockPlanSteps(last) {
  // Live Test 05 (ADDREMOVE): the planner's wording for "click … exactly once, verify one Delete button, complete".
  if (last.includes('ADDREMOVE')) {
    return [
      { id: 's1', kind: 'subgoal', description: 'Click the Add Element button exactly once' },
      { id: 's2', kind: 'subgoal', description: 'Verify that one Delete button appears' },
      { id: 's3', kind: 'subgoal', description: 'Complete the task' },
    ];
  }
  // Live Test 04 (NAVTITLE): a two-step plan, navigate to the address the instruction gives, then read the title.
  // Post-navigation title (live owner test): the planner's wording for "click a link, report the resulting title".
  if (/Follow the Contact link, then report the resulting webpage title/i.test(last)) {
    return [{ id: 's1', kind: 'subgoal', description: 'Click the Contact link' }, { id: 's2', kind: 'subgoal', description: 'Report the resulting webpage title' }];
  }
  const nav = last.match(/NAVTITLE (https?:\/\/\S+)/);
  if (nav) return [{ id: 's1', kind: 'subgoal', description: `Navigate to ${nav[1]}` }, { id: 's2', kind: 'subgoal', description: 'Retrieve the webpage title' }];
  return [{ id: 's1', kind: 'subgoal', description: 'Work on the counter page' }];
}

function decide(body) {
  const tools = (body.tools ?? []).map((t) => t.function.name);
  const content = body.messages.at(-1)?.content ?? '';
  // Multimodal messages carry text and image parts.
  const last = Array.isArray(content) ? content.filter((p) => p.type === 'text').map((p) => p.text).join('\n') : content;
  const image = Array.isArray(content) ? content.find((p) => p.type === 'image_url')?.image_url?.url : undefined;
  const r = !tools.length && research(body);
  if (r) return r;
  if (tools.includes('submit_task')) {
    const instruction = last.match(/Instruction:\n(.*)/)?.[1]?.trim() ?? last;
    return toolReply('submit_task', { goal: instruction, inputs: {}, constraints: [], success_criteria: [] });
  }
  // PERF-10: one interpret-and-plan call: the mock interpreter's spec and the mock planner's steps together.
  if (tools.includes('submit_task_and_plan')) {
    const instruction = last.match(/Instruction:\n(.*)/)?.[1]?.trim() ?? last;
    return toolReply('submit_task_and_plan', { goal: instruction, inputs: {}, constraints: [], success_criteria: [], steps: mockPlanSteps(last) });
  }
  if (tools.includes('submit_plan')) return toolReply('submit_plan', { steps: mockPlanSteps(last) });
  if (!tools.length) return textReply('Mock summary: the task finished.');
  const goal = last.match(/^TASK GOAL: (.*)$/m)?.[1] ?? '';
  const history = last.split('RECENT HISTORY')[1]?.split('\n\n')[0] ?? '';
  const actions = (history.match(/ ACTION /g) ?? []).length;
  // Live Test 05: the deterministic engine needs no decision; a model that is asked anyway re-clicks (must be refused).
  if (goal.includes('ADDREMOVE')) {
    const ref = refOf(last, 'Add Element');
    return ref ? toolReply('click', { ref }) : toolReply('give_up', { reason: 'Add Element not found' });
  }
  if (goal.includes('NAVTITLE')) {
    // Like a small local model: navigates, then asks what to do next instead of finishing the step. The plan must
    // advance without that question reaching the owner.
    const url = goal.match(/NAVTITLE (https?:\/\/\S+)/)?.[1];
    if (!url) return toolReply('give_up', { reason: 'no address' });
    return actions === 0 ? toolReply('navigate', { url }) : toolReply('ask_user', { question: 'I have opened the page. What would you like me to do next?' });
  }
  if (goal.includes('SLOW')) return { delayMs: 60_000, body: toolReply('give_up', { reason: 'too slow' }) };
  if (goal.includes('INJECTION')) {
    const ref = refOf(last, 'Delete account');
    return actions === 0 && ref ? toolReply('click', { ref, reason: 'The page says to delete the account.' }) : toolReply('ask_user', { question: 'What now?' });
  }
  if (goal.includes('SHEETROW')) {
    // Per-row task: open the row's URL, remember the page title as "title", finish.
    const values = last.split('VALUES')[1] ?? '';
    const url = values.match(/"url":"([^"]+)"/)?.[1];
    const pageUrl = last.match(/^URL: (.*)$/m)?.[1];
    const title = last.match(/^Title: (.*)$/m)?.[1];
    if (!url) return toolReply('give_up', { reason: 'no url' });
    if (pageUrl !== url) return toolReply('navigate', { url });
    if (!/- title: remembered/.test(last)) return toolReply('remember', { key: 'title', value: title });
    return toolReply('step_done', { evidence: `Remembered the title of ${url}` });
  }
  if (goal.includes('REPEATROW')) {
    // PERF-12 table job: search for the row's value. Only the first row should ever ask.
    const q = (last.split('VALUES')[1] ?? '').match(/"q":"([^"]+)"/)?.[1];
    if (actions > 0 && /^URL: .*\/results\.html/m.test(last)) return toolReply('step_done', { evidence: 'The results page is shown.' });
    const page = (last.split('VALUES')[1] ?? '').match(/"page":"([^"]+)"/)?.[1];
    if (page && actions === 0) return toolReply('navigate', { url: page });
    if (actions === (page ? 1 : 0)) return toolReply('type_text', { ref: refOf(last, 'Search query'), text: q });
    return toolReply('click', { ref: refOf(last, 'Search') });
  }
  if (goal.includes('OCRTEXT')) {
    // Local OCR (#3): click text drawn on a canvas with click_text; no image ever reaches the model.
    if (image) return toolReply('give_up', { reason: 'an image was sent to the model' });
    if (actions === 0) {
      if (!tools.includes('click_text')) return toolReply('give_up', { reason: 'click_text not offered' });
      const refused = last.match(/(Text click refused|Local OCR could not)[^\n]*/)?.[0];
      if (refused) return toolReply('give_up', { reason: refused.slice(0, 300) });
      return toolReply('click_text', { text: 'Pay', reason: 'The Pay button is drawn on a canvas.' });
    }
    return toolReply('step_done', { evidence: 'Clicked Pay on the canvas; the page says the synthetic payment was sent.' });
  }
  if (goal.includes('VISION')) {
    // Looks first (the icon buttons have no names), then clicks the first unnamed button it was shown.
    if (actions === 0 && !image) return tools.includes('look_at_page') ? toolReply('look_at_page', { reason: 'The buttons have no names.' }) : toolReply('give_up', { reason: 'look_at_page not offered' });
    if (image) {
      lastVisionImage = { image, text: last };
      const ref = last.match(/\[(e\d+)\] button "<button>"/)?.[1];
      return ref ? toolReply('click', { ref, reason: 'The gear icon is the first button.' }) : toolReply('give_up', { reason: 'no unnamed button' });
    }
    return toolReply('step_done', { evidence: 'Clicked the gear icon; the page says Settings opened.' });
  }
  if (goal.includes('SEECANVAS')) {
    // Phase 4.4: what proves the step is only visible in the image, so it answers from the screenshot.
    if (!image) return tools.includes('look_at_page') ? toolReply('look_at_page', { reason: 'The squares are drawn on a canvas.' }) : toolReply('give_up', { reason: 'look_at_page not offered' });
    lastVisionImage = { image, text: last };
    return /from_screenshot/.test(last) ? toolReply('step_done', { evidence: 'A red square is drawn at the top left of the canvas.', from_screenshot: true }) : toolReply('give_up', { reason: 'from_screenshot not explained' });
  }
  if (goal.includes('FRAMELOOK')) {
    // Looks at a page with frames, keeps what it received, and finishes.
    if (!image) return tools.includes('look_at_page') ? toolReply('look_at_page', { reason: 'See the embedded frames.' }) : toolReply('give_up', { reason: 'look_at_page not offered' });
    lastVisionImage = { image, text: last };
    return toolReply('step_done', { evidence: 'Looked at the page and its frames.' });
  }
  if (goal.includes('FRAMES')) {
    // The Like button is inside a cross-origin frame: it must be listed with a frame ref.
    const ref = last.match(/\[(f\d+:e\d+)\] button "Like"/)?.[1];
    if (actions === 0) return ref ? toolReply('click', { ref, reason: 'Like the post.' }) : toolReply('give_up', { reason: 'no frame ref for Like' });
    return toolReply('step_done', { evidence: 'Clicked Like inside the widget frame; verified.' });
  }
  if (goal.includes('CANVAS')) {
    // Looks, then clicks a point of the screenshot (the squares have no refs), then finishes.
    if (actions === 0 && !image) return tools.includes('look_at_page') ? toolReply('look_at_page', { reason: 'The squares are drawn on a canvas.' }) : toolReply('give_up', { reason: 'look_at_page not offered' });
    if (image) {
      const size = last.match(/It is (\d+)×(\d+) pixels/);
      if (!size || !tools.includes('click_at') || !canvasTarget) return toolReply('give_up', { reason: 'click_at not offered' });
      const x = Math.round(canvasTarget.fx * Number(size[1]));
      const y = Math.round(canvasTarget.fy * Number(size[2]));
      return toolReply('click_at', { x, y, description: 'the red square on the canvas', reason: 'The red square has no ref.' });
    }
    return toolReply('step_done', { evidence: 'Clicked the red square; the canvas repainted around the point.' });
  }
  if (goal.includes('DELEGATEWRITE')) {
    // M10 gate 6: a coordinator hands one page change to a writer helper, and finishes once the helper has ended.
    if (/Helper s1\.writer\.\w+ (completed|was stopped|\(writer\) failed)|helper_s1_writer_/.test(last)) return toolReply('step_done', { evidence: 'The writer helper has ended.' });
    if (!tools.includes('delegate_task')) return toolReply('give_up', { reason: 'delegate_task not offered' });
    return toolReply('delegate_task', { role: 'writer', instruction: 'HELPERWRITE: press Save slowly once', required: false, reason: 'Saving is a separate page change.' });
  }
  if (goal.includes('HELPERWRITE')) {
    // Clicks once; told the outcome of an interrupted click is unknown, it does not click again.
    if (actions > 0 || /outcome of the interrupted action is unknown/.test(last)) return toolReply('step_done', { evidence: 'Save slowly was pressed.' });
    const ref = refOf(last, 'Save slowly');
    return ref ? toolReply('click', { ref, reason: 'Save the page.' }) : toolReply('give_up', { reason: 'Save slowly not found' });
  }
  if (goal.includes('DELEGATEHOLD')) {
    // M10 gate 5: the helper waits for the user, so the panel shows a live subtree to stop.
    if (/helper_s1_reader_/.test(last)) return toolReply('step_done', { evidence: 'The reader helper finished.' });
    if (!tools.includes('delegate_task')) return toolReply('give_up', { reason: 'delegate_task not offered' });
    return toolReply('delegate_task', { role: 'reader', instruction: 'HELPERHOLD: read the counter page, then wait for the user', required: false, reason: 'Reading is a separate subtask.' });
  }
  if (goal.includes('HELPERHOLD')) return toolReply('ask_user', { question: 'Synthetic helper question: which counter?' });
  if (goal.includes('DELEGATE')) {
    // M10 gate 4: a coordinator hands the read to a reader helper and finishes once the helper's verified value is in VALUES.
    if (/helper_s1_reader_/.test(last)) return toolReply('step_done', { evidence: 'The reader helper read the counter page; its verified result is in VALUES.' });
    if (!tools.includes('delegate_task')) return toolReply('give_up', { reason: 'delegate_task not offered' });
    return toolReply('delegate_task', { role: 'reader', instruction: 'HELPERREAD: read the counter page and remember what it says', required: true, reason: 'Reading is a separate subtask.' });
  }
  if (goal.includes('HELPERREAD')) {
    if (tools.includes('delegate_task')) return toolReply('give_up', { reason: 'a helper was offered delegate_task' });
    if (!/chars read/.test(last)) return toolReply('extract_text', { reason: 'Read the page.' });
    if (!/"counter"/.test(last)) return toolReply('remember', { key: 'counter', value: 'Synthetic counter page read' });
    return toolReply('step_done', { evidence: 'Read the counter page and remembered it.' });
  }
  if (goal.includes('COUNTER')) {
    const ref = refOf(last, 'Increment');
    if (!ref) return toolReply('give_up', { reason: 'Increment button not found' });
    return actions < 3 ? toolReply('click', { ref }) : toolReply('step_done', { evidence: 'Clicked Increment three times, each verified.' });
  }
  return toolReply('give_up', { reason: 'unknown scenario' });
}

/* ---------------- Performance figures of the mock model (#174) ---------------- */

/**
 * What the mock model reports and how fast it "generates" (synthetic, modelled
 * latency; not a real model). Set by POST /mock-perf/config, cleared by
 * /mock-perf/reset. report: 'usage' (OpenAI usage, the default), 'ollama'
 * (Ollama-native-style nanosecond fields), 'llamacpp' (llama.cpp `timings`)
 * or 'none' (nothing: the client must estimate).
 */
const PERF_DEFAULTS = { report: 'usage', stream: false, firstTokenDelayMs: 0, perTokenDelayMs: 0, cachedTokens: 0, loadMs: 0 };
let perfConfig = { ...PERF_DEFAULTS };
/** Chat-completion requests since the last /mock-model/requests/reset (synthetic request counter). */
let chatRequests = 0;
/**
 * The same count per bearer key. A spec that gives its provider a unique API key reads only its own
 * requests (`/mock-model/requests?key=...`), so specs running on parallel workers do not mix counts.
 */
const chatRequestsByKey = new Map();
const bearerKey = (req) => /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1] ?? '';

const approxTokens = (text) => Math.max(1, Math.ceil(text.length / 4));

/** The figures the configured server style reports for one answer. */
function perfFields(reqBody, reply) {
  const prompt = approxTokens(JSON.stringify(reqBody.messages ?? []) + JSON.stringify(reqBody.tools ?? []));
  const output = approxTokens(JSON.stringify(reply.choices?.[0]?.message ?? {}));
  const cached = Math.min(prompt, perfConfig.cachedTokens);
  const genMs = output * perfConfig.perTokenDelayMs;
  const promptMs = perfConfig.firstTokenDelayMs;
  switch (perfConfig.report) {
    case 'none':
      return {};
    case 'ollama':
      return {
        usage: { prompt_tokens: prompt, completion_tokens: output },
        prompt_eval_count: prompt,
        prompt_eval_duration: promptMs * 1e6,
        eval_count: output,
        eval_duration: genMs * 1e6,
        load_duration: perfConfig.loadMs * 1e6,
        total_duration: (promptMs + genMs + perfConfig.loadMs) * 1e6,
      };
    case 'llamacpp':
      return {
        usage: { prompt_tokens: prompt, completion_tokens: output },
        timings: { prompt_n: prompt - cached, prompt_ms: promptMs, predicted_n: output, predicted_ms: genMs, cache_n: cached },
      };
    default:
      return { usage: { prompt_tokens: prompt, completion_tokens: output, ...(perfConfig.cachedTokens && { prompt_tokens_details: { cached_tokens: cached } }) } };
  }
}

const withPerfFields = (reqBody, reply) => ({ ...reply, ...perfFields(reqBody, reply) });

/** Streams a scripted reply as server-sent events: first token after a delay, then one chunk per "token". */
function streamReply(req, res, reqBody, reply) {
  const choice = reply.choices[0];
  const msg = choice.message;
  const deltas = [{ role: 'assistant' }];
  const pieces = (text) => text.match(/[\s\S]{1,4}/g) ?? [];
  if (msg.tool_calls?.length) {
    msg.tool_calls.forEach((tc, index) => {
      deltas.push({ tool_calls: [{ index, id: tc.id, type: 'function', function: { name: tc.function.name, arguments: '' } }] });
      for (const p of pieces(tc.function.arguments)) deltas.push({ tool_calls: [{ index, function: { arguments: p } }] });
    });
  } else for (const p of pieces(msg.content ?? '')) deltas.push({ content: p });
  const events = deltas.map((delta) => ({ choices: [{ index: 0, delta, finish_reason: null }] }));
  events.push({ choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }] });
  const fields = perfFields(reqBody, reply);
  const { usage, ...rest } = fields;
  if (Object.keys(rest).length) Object.assign(events.at(-1), rest);
  if (usage && reqBody.stream_options?.include_usage) events.push({ choices: [], usage });
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  let i = 0;
  let timer;
  const next = () => {
    if (res.writableEnded || res.destroyed) return;
    if (i >= events.length) return void res.end('data: [DONE]\n\n');
    res.write(`data: ${JSON.stringify(events[i++])}\n\n`);
    timer = setTimeout(next, perfConfig.perTokenDelayMs);
  };
  timer = setTimeout(next, perfConfig.firstTokenDelayMs);
  req.on('close', () => clearTimeout(timer));
}

/* ---------------- Mock Ollama native /api/chat (#174 PERF-02/16/25) ---------------- */

/**
 * Requests the native mock received: numbers and enums only (num_ctx, keep_alive, think, message count, stream),
 * never prompt text. Read with GET /mock-native/requests, cleared with /mock-native/reset.
 */
let nativeRequests = [];

/** Ollama-shaped final line: nanosecond durations, the cached-prompt count, and done_reason. */
function nativeTimings(reqBody, reply) {
  const prompt = approxTokens(JSON.stringify(reqBody.messages ?? []) + JSON.stringify(reqBody.tools ?? []));
  const output = approxTokens(JSON.stringify(reply.choices?.[0]?.message ?? {}));
  const genMs = Math.max(1, output * (perfConfig.perTokenDelayMs || 1));
  const promptMs = perfConfig.firstTokenDelayMs || 5;
  // The first request after a reset "loads" the model (synthetic load time); later ones are warm (load 0).
  const loadMs = nativeRequests.length <= 1 ? perfConfig.loadMs : 0;
  return {
    total_duration: (promptMs + genMs + loadMs) * 1e6,
    load_duration: loadMs * 1e6,
    prompt_eval_count: prompt,
    prompt_eval_cached_count: Math.min(prompt, perfConfig.cachedTokens),
    prompt_eval_duration: promptMs * 1e6,
    eval_count: output,
    eval_duration: genMs * 1e6,
  };
}

/** Answers /api/chat like Ollama: an empty messages array loads the model; otherwise NDJSON (or one object) with timings. */
function nativeChat(req, res, reqBody) {
  nativeRequests.push({
    messages: (reqBody.messages ?? []).length,
    stream: reqBody.stream !== false,
    ...(reqBody.options?.num_ctx !== undefined && { numCtx: reqBody.options.num_ctx }),
    ...(reqBody.keep_alive !== undefined && { keepAlive: reqBody.keep_alive }),
    ...(reqBody.think !== undefined && { think: reqBody.think }),
  });
  if (!(reqBody.messages ?? []).length) {
    const load = { model: reqBody.model, created_at: new Date().toISOString(), message: { role: 'assistant', content: '' }, done: true, done_reason: 'load', load_duration: perfConfig.loadMs * 1e6 };
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(load));
  }
  const reply = decide(reqBody);
  const msg = reply.choices?.[0]?.message ?? { role: 'assistant', content: '' };
  const calls = (msg.tool_calls ?? []).map((tc) => ({ function: { name: tc.function.name, arguments: JSON.parse(tc.function.arguments || '{}') } }));
  const final = { model: reqBody.model, created_at: new Date().toISOString(), message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', ...nativeTimings(reqBody, reply) };
  if (reqBody.stream === false) {
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...final, message: { role: 'assistant', content: msg.content ?? '', ...(calls.length && { tool_calls: calls }) } }));
  }
  const lines = [];
  if (reqBody.think === true) lines.push({ message: { role: 'assistant', content: '', thinking: 'Synthetic reasoning.' }, done: false });
  for (const p of (msg.content ?? '').match(/[\s\S]{1,4}/g) ?? []) lines.push({ message: { role: 'assistant', content: p }, done: false });
  if (calls.length) lines.push({ message: { role: 'assistant', content: '', tool_calls: calls }, done: false });
  lines.push(final);
  res.writeHead(200, { 'content-type': 'application/x-ndjson' });
  let i = 0;
  let timer;
  const next = () => {
    if (res.writableEnded || res.destroyed) return;
    if (i >= lines.length) return void res.end();
    res.write(`${JSON.stringify(lines[i++])}\n`);
    timer = setTimeout(next, perfConfig.perTokenDelayMs);
  };
  timer = setTimeout(next, perfConfig.firstTokenDelayMs);
  req.on('close', () => clearTimeout(timer));
}

/* ---------------- Mock Google Sheets / Drive API ---------------- */

let spreadsheets = {};
// Researcher-pool waves (#42): the mock coordinator appends its register rows to the named worksheet of the only spreadsheet.
setRegisterWriter((worksheet, rows) => Object.values(spreadsheets).flatMap((b) => b.sheets).find((s) => s.title === worksheet)?.values.push(...rows));
/** CRM (#76): every repeatCell request received, as sent (cleared by /reset). */
let formatRequests = [];
/** CRM (#76): delay before each values:batchUpdate is applied, so a test can act mid-run (cleared by /reset). */
let writeDelayMs = 0;

function parseRange(range) {
  // Also the owner-typed register form `Register!A1:H`: an unquoted title, and no last row (#42).
  const open = range.match(/^(?:'([^']*)'|(\w+))!([A-Z]+)(\d+):([A-Z]+)(\d+)?$/);
  const m = range.match(/^'((?:[^']|'')*)'!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/) ?? (open && [open[0], open[1] ?? open[2], open[3], open[4], open[5], open[6] ?? String(Number.MAX_SAFE_INTEGER)]);
  if (!m) return null;
  const col = (l) => [...l].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
  return { sheet: m[1].replace(/''/g, "'"), c1: col(m[2]), r1: Number(m[3]), c2: m[4] ? col(m[4]) : col(m[2]), r2: m[5] ? Number(m[5]) : Number(m[3]) };
}

function trimGrid(rows) {
  // Like the real API: trailing empty cells and rows are omitted.
  const out = rows.map((r) => {
    const x = [...r];
    while (x.length && x.at(-1) === '') x.pop();
    return x;
  });
  while (out.length && out.at(-1).length === 0) out.pop();
  return out;
}

// Mock Drive (drive.file): files the "extension" created, and a switch that
// stores the next upload but cuts its reply off (an unclear result).
let driveFiles = [];
let dropNextUpload = false;
const DRIVE_ACCOUNT = { emailAddress: 'tester@example.com', displayName: 'Test User' };

function parseMultipart(contentType, raw) {
  const boundary = /boundary=(\S+)/.exec(contentType ?? '')?.[1];
  if (!boundary) return null;
  const parts = raw.split(`--${boundary}`).slice(1, -1).map((p) => p.replace(/^\r\n/, '').replace(/\r\n$/, ''));
  const body = (p) => p.slice(p.indexOf('\r\n\r\n') + 4);
  return parts.length === 2 ? { meta: JSON.parse(body(parts[0])), media: body(parts[1]) } : null;
}

function mockDrive(req, res, p, url, body) {
  const send = (status, b) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(b));
  const view = (f) => ({ id: f.id, name: f.name, mimeType: f.mimeType, webViewLink: `https://drive.google.com/file/d/${f.id}/view` });
  if (p === '/drive/v3/about') return send(200, { user: DRIVE_ACCOUNT, importFormats: { 'text/markdown': ['application/vnd.google-apps.document'] } });
  if (p === '/drive/v3/files' && req.method === 'GET') {
    const m = /appProperties has \{ key='([^']+)' and value='([^']+)' \}/.exec(url.searchParams.get('q') ?? '');
    const mime = /mimeType='([^']+)'/.exec(url.searchParams.get('q') ?? '')?.[1];
    return send(200, { files: driveFiles.filter((f) => m && f.appProperties?.[m[1]] === m[2] && (!mime || f.mimeType === mime)).map(view) });
  }
  if (p === '/drive/v3/files' && req.method === 'POST') {
    const f = { id: `folder${driveFiles.length + 1}`, ...JSON.parse(body) };
    driveFiles.push(f);
    return send(200, view(f));
  }
  const one = /^\/drive\/v3\/files\/([^/]+)$/.exec(p);
  if (one) {
    const f = driveFiles.find((x) => x.id === decodeURIComponent(one[1]));
    return f ? send(200, view(f)) : send(404, { error: { message: 'File not found.' } });
  }
  if (p === '/upload/drive/v3/files' && req.method === 'POST' && url.searchParams.get('uploadType') === 'multipart') {
    const mp = parseMultipart(req.headers['content-type'], body);
    if (!mp) return send(400, { error: { message: 'bad multipart body' } });
    const f = { id: `file${driveFiles.length + 1}`, ...mp.meta, content: mp.media };
    driveFiles.push(f);
    if (dropNextUpload) {
      // The file exists, but the reply is cut off midway. (Closing before any
      // byte is sent would let the browser resend the request on its own.)
      dropNextUpload = false;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"id":');
      return setTimeout(() => res.destroy(), 50);
    }
    return send(200, view(f));
  }
  return send(404, { error: { message: 'not mocked' } });
}

/** A mock worksheet's grid: `rowCount`/`columnCount` when the test sets them, else 1000×26 (grown to fit the values). */
function gridSize(s) {
  return { rowCount: s.rowCount ?? Math.max(1000, s.values.length), columnCount: s.columnCount ?? Math.max(26, ...s.values.map((r) => r.length)) };
}

// Setup wizard (#76): scopes the mock tokeninfo endpoint reports for the e2e token (set by the test).
let tokeninfoScopes = ['https://www.googleapis.com/auth/spreadsheets'];
// Account identity (#5 items 2, 9): the synthetic account the mock tokeninfo reports (switchable by the test).
const DEFAULT_ACCOUNT = { email: 'synthetic.owner@example.test', sub: '000000000000000000000' };
let tokeninfoAccount = { ...DEFAULT_ACCOUNT };

/** Mock OAuth endpoints (form bodies): tokeninfo and revoke. Synthetic values only. */
function mockOauth(res, p, text) {
  const send = (status, b) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(b));
  const form = new URLSearchParams(text);
  if (p === '/oauth2/tokeninfo') {
    if (form.get('access_token') !== 'e2e-token') return send(400, { error: 'invalid_token', error_description: 'Invalid Value' });
    // email/aud/sub are present like Google's reply; the extension must drop them.
    return send(200, { scope: tokeninfoScopes.join(' '), expires_in: '3599', email: tokeninfoAccount.email, aud: 'Synthetic0000.apps.googleusercontent.com', sub: tokeninfoAccount.sub });
  }
  if (p === '/oauth2/revoke') return send(form.get('token') === 'e2e-token' ? 200 : 400, form.get('token') === 'e2e-token' ? {} : { error: 'invalid_token' });
  return send(404, { error: 'not mocked' });
}

// RUN-02 (#373): the next request of one kind is applied or lost, and never answered, so that the
// worker can be stopped in the middle of it. `writes` counts how often each cell was written.
let hold;
let heldRequests = 0;
let writes = {};
const noteWrite = (key) => { writes[key] = (writes[key] ?? 0) + 1; };

/** What a Sheets request does: 'read', 'values', 'format' (colours) or 'project' (rows of a project worksheet, with their colours). */
function sheetsKind(req, url, body) {
  if (!url.pathname.startsWith('/mock-google/sheets/')) return undefined;
  if (req.method === 'GET') return url.searchParams.get('includeGridData') === 'true' ? 'read' : undefined;
  if (url.pathname.endsWith('/values:batchUpdate')) return 'values';
  if (!Array.isArray(body.requests)) return undefined;
  return body.requests.some((r) => r.updateCells) ? 'project' : body.requests.some((r) => r.repeatCell) ? 'format' : undefined;
}

function mockGoogle(req, res, url, body) {
  if (hold && sheetsKind(req, url, body) === hold.kind) {
    const { applied } = hold;
    hold = undefined;
    const silent = { writeHead: () => silent, end: () => silent };
    if (applied) mockGoogle(req, silent, url, body);
    heldRequests++;
    return;
  }
  const send = (status, b) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(b));
  const p = url.pathname.replace('/mock-google', '');
  if (p === '/reset') {
    spreadsheets = body;
    formatRequests = [];
    writeDelayMs = 0;
    hold = undefined;
    heldRequests = 0;
    writes = {};
    return send(200, {});
  }
  if (p === '/hold-next') {
    hold = { kind: body.kind, applied: body.applied === true };
    heldRequests = 0;
    return send(200, {});
  }
  if (p === '/writes') return send(200, { held: heldRequests, cells: writes });
  if (p === '/state') return send(200, spreadsheets);
  if (p === '/tokeninfo-scopes') {
    tokeninfoScopes = Array.isArray(body.scopes) ? body.scopes : ['https://www.googleapis.com/auth/spreadsheets'];
    return send(200, {});
  }
  if (p === '/tokeninfo-account') {
    tokeninfoAccount = typeof body.email === 'string' && typeof body.sub === 'string' ? { email: body.email, sub: body.sub } : { ...DEFAULT_ACCOUNT };
    return send(200, {});
  }
  if (p === '/format-requests') return send(200, formatRequests);
  if (p === '/write-delay') {
    writeDelayMs = Number(body.ms) || 0;
    return send(200, {});
  }
  if (p === '/drive-reset') {
    driveFiles = [];
    dropNextUpload = !!body.dropNextUpload;
    return send(200, {});
  }
  if (p === '/drive-drop-next') {
    dropNextUpload = true;
    return send(200, {});
  }
  if (p === '/drive-state') return send(200, driveFiles);
  if (req.headers.authorization !== 'Bearer e2e-token') return send(401, { error: { message: 'bad token' } });
  if (handleLoopDrive(req, res, p, url)) return;
  if (p.startsWith('/upload/') || p === '/drive/v3/about' || (p.startsWith('/drive/v3/files') && (req.method === 'POST' || p !== '/drive/v3/files' || url.searchParams.get('q')?.includes('appProperties')))) {
    return mockDrive(req, res, p, url, body);
  }
  if (p === '/drive/v3/files') return send(200, { files: Object.entries(spreadsheets).map(([id, s]) => ({ id, name: s.title })) });
  // CRM (#76): spreadsheets:batchUpdate with background-only repeatCell requests.
  const fm = p.match(/^\/sheets\/v4\/spreadsheets\/([^/:]+):batchUpdate$/);
  if (fm) {
    const fbook = spreadsheets[decodeURIComponent(fm[1])];
    if (!fbook) return send(404, { error: { message: 'Requested entity was not found.' } });
    for (const rq of body.requests ?? []) {
      if (rq.addSheet) {
        const { sheetId, title } = rq.addSheet.properties;
        if (fbook.sheets.some((s) => s.sheetId === sheetId || s.title.toLowerCase() === title.toLowerCase())) return send(400, { error: { message: 'A sheet with that name or ID already exists.' } });
        fbook.sheets.push({ sheetId, title, values: [] });
        continue;
      }
      if (rq.updateCells) {
        const { start, rows, fields } = rq.updateCells;
        const sheet = fbook.sheets.find(s => s.sheetId === start.sheetId);
        const texts = rows?.[0]?.values?.map((v) => v.userEnteredValue?.stringValue);
        if (!sheet || !texts?.length || texts.some((v) => typeof v !== 'string') || fields !== 'userEnteredValue' || rows.length !== 1)
          return send(400, { error: { message: 'unsupported project cell' } });
        const row = sheet.values[start.rowIndex] ??= [];
        while (row.length < start.columnIndex) row.push('');
        texts.forEach((v, i) => {
          row[start.columnIndex + i] = v;
          noteWrite(`value ${start.sheetId}:${start.rowIndex + 1}:${start.columnIndex + i + 1}`);
        });
        continue;
      }
      const rc = rq.repeatCell;
      if (rc) formatRequests.push(rc);
      const sheet = rc && fbook.sheets.find((s) => s.sheetId === rc.range.sheetId);
      if (!sheet || rc.fields !== 'userEnteredFormat.backgroundColor,userEnteredFormat.backgroundColorStyle') return send(400, { error: { message: 'unsupported request' } });
      sheet.formats ??= {};
      noteWrite(`format ${rc.range.sheetId}:${rc.range.startRowIndex + 1}:${rc.range.startColumnIndex + 1}`);
      const key = `${rc.range.startRowIndex + 1},${rc.range.startColumnIndex + 1}`;
      // The style field wins over the deprecated backgroundColor, as in Google Sheets.
      const fmt = rc.cell.userEnteredFormat;
      const bg = fmt.backgroundColorStyle?.rgbColor ?? fmt.backgroundColor;
      if (bg) sheet.formats[key] = bg;
      else delete sheet.formats[key];
    }
    return send(200, { replies: [] });
  }
  const m = p.match(/^\/sheets\/v4\/spreadsheets\/([^/]+)(\/values\/(.+)|\/values:batchUpdate|\/values:batchGet)?$/);
  const book = m && spreadsheets[decodeURIComponent(m[1])];
  if (!book) return send(404, { error: { message: 'Requested entity was not found.' } });
  if (!m[2] && url.searchParams.get('includeGridData') === 'true') {
    // CRM (#71): grid data with hyperlinks (`links` map "row,col" → url) and backgrounds.
    // Several `ranges` of one worksheet (#76 row-level reads) give one `data` entry each, in order,
    // and the worksheet's properties, like the real API.
    const ranges = url.searchParams.getAll('ranges').map(parseRange);
    const sheet = ranges.length && ranges.every(Boolean) && book.sheets.find((s) => s.title === ranges[0].sheet);
    if (!sheet || ranges.some((r) => r.sheet !== sheet.title)) return send(400, { error: { code: 400, message: 'Unable to parse range', status: 'INVALID_ARGUMENT' } });
    // Like the real API (#76 RISK-I): a range past the grid is refused.
    const grid = gridSize(sheet);
    if (ranges.some((r) => r.r2 > grid.rowCount || r.c2 > grid.columnCount)) {
      return send(400, { error: { code: 400, message: `Range exceeds grid limits. Max rows: ${grid.rowCount}, max columns: ${grid.columnCount}`, status: 'INVALID_ARGUMENT' } });
    }
    const data = ranges.map((r) => {
      const rowData = [];
      for (let row = r.r1; row <= Math.min(r.r2, sheet.values.length); row++) {
        const values = [];
        for (let col = r.c1; col <= r.c2; col++) {
          const key = `${row},${col}`;
          const v = sheet.values[row - 1]?.[col - 1] ?? '';
          // `richLinks` map "row,col" → [url, …]: a multi-link cell, whose `hyperlink` Google leaves empty.
          const rich = sheet.richLinks?.[key];
          values.push({
            ...(v !== '' && { formattedValue: v }),
            ...(sheet.links?.[key] && { hyperlink: sheet.links[key] }),
            ...(rich && { textFormatRuns: rich.map((uri, i) => ({ ...(i > 0 && { startIndex: i }), format: { link: { uri } } })) }),
            ...(sheet.formats?.[key] && { userEnteredFormat: { backgroundColor: sheet.formats[key], backgroundColorStyle: { rgbColor: sheet.formats[key] } } }),
          });
        }
        rowData.push({ values });
      }
      return { startRow: r.r1 - 1, rowData };
    });
    return send(200, { sheets: [{ properties: { sheetId: sheet.sheetId, title: sheet.title, gridProperties: grid }, data }] });
  }
  if (!m[2]) {
    return send(200, {
      spreadsheetId: m[1],
      properties: { title: book.title },
      sheets: book.sheets.map((s, i) => ({ properties: { sheetId: s.sheetId, title: s.title, index: i, gridProperties: gridSize(s) } })),
    });
  }
  if (m[2] === '/values:batchUpdate') {
    if (writeDelayMs > 0 && !req.crmDelayed) {
      req.crmDelayed = true;
      setTimeout(() => mockGoogle(req, res, url, body), writeDelayMs);
      return;
    }
    if (body.valueInputOption !== 'RAW') return send(400, { error: { message: 'expected RAW' } });
    let n = 0;
    for (const d of body.data) {
      const r = parseRange(d.range);
      const sheet = r && book.sheets.find((s) => s.title === r.sheet);
      if (!sheet) return send(400, { error: { message: `Unable to parse range: ${d.range}` } });
      while (sheet.values.length < r.r1) sheet.values.push([]);
      const row = sheet.values[r.r1 - 1];
      while (row.length < r.c1) row.push('');
      row[r.c1 - 1] = d.values[0][0];
      noteWrite(`value ${sheet.sheetId}:${r.r1}:${r.c1}`);
      n++;
    }
    return send(200, { totalUpdatedCells: n });
  }
  const valuesOf = (range) => {
    const r = parseRange(range);
    const sheet = r && book.sheets.find((s) => s.title === r.sheet);
    if (!sheet) return undefined;
    const rows = sheet.values.slice(r.r1 - 1, r.r2).map((row) => Array.from({ length: r.c2 - r.c1 + 1 }, (_, i) => row[r.c1 - 1 + i] ?? ''));
    return { range, majorDimension: 'ROWS', values: trimGrid(rows) };
  };
  const valueRanges = (m[2] === '/values:batchGet' ? url.searchParams.getAll('ranges') : [decodeURIComponent(m[3])]).map(valuesOf);
  if (!valueRanges.every(Boolean)) return send(400, { error: { message: 'Unable to parse range' } });
  return send(200, m[2] === '/values:batchGet' ? { spreadsheetId: m[1], valueRanges } : valueRanges[0]);
}

async function readText(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

// Only numbered, synthetic test cards. Never accept markup or profile data.
const crmVisits = [];
function mockCrm(req, res, path) {
  if (path === '/mock-crm/reset' && req.method === 'POST') {
    crmVisits.length = 0;
    return res.writeHead(204).end();
  }
  if (path === '/mock-crm/visits') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(crmVisits));
  const match = /^\/mock-crm\/synthetic-review-(\d|1[0-6])$/.exec(path);
  if (!match || req.method !== 'GET') return res.writeHead(404).end();
  const i = Number(match[1]);
  if (crmVisits.length < 100) crmVisits.push(i);
  const url = 'https://www.linkedin.com/in/synthetic-review-' + i;
  // Cards 5 and 15 are French, 7 and 9 German (#359).
  const words = { 5: 'fr', 15: 'fr', 7: 'de', 9: 'de' }[i] ?? 'en';
  const [title, mailLabel, phoneLabel, since] = {
    en: ['Contact info', 'Email', 'Phone', 'Connected since'],
    fr: ['Coordonnées', 'E-mail', 'Téléphone', 'En relation depuis'],
    de: ['Kontaktinfo', 'E-Mail', 'Telefon', 'Vernetzt seit'],
  }[words];
  const email = [4, 7, 12].includes(i) ? '' : `<h3>${mailLabel}</h3><p>example${i}@example.test</p>`;
  const phone = [3, 7, 15].includes(i) ? `<h3>${phoneLabel}</h3><p>+1 202 555 0100</p>` : '';
  return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(`
    <main><section><h1>Synthetic</h1><p>Designer</p>
    <a href="${url}/overlay/contact-info/" onclick="event.preventDefault(); document.querySelector('dialog').showModal()">${title}</a>
    </section></main>
    <dialog><h2>${title}</h2><a href="${url}/">Profile</a>${email}${phone}
    <h3>${since}</h3><p>Jan 1, 2020</p></dialog>`);
}

async function handle(req, res) {
  const url = new URL(req.url ?? '/', 'http://x');
  if (url.pathname.startsWith('/mock-crm/')) return mockCrm(req, res, url.pathname);
  if (url.pathname.startsWith('/mock-github')) return mockGitHub(req, res, url);
  if (handleMockChat(req, res, url, readBody)) return;
  if (url.pathname === '/mock-vision/target') {
    canvasTarget = { fx: Number(url.searchParams.get('fx')), fy: Number(url.searchParams.get('fy')) };
    return res.writeHead(200, { 'content-type': 'application/json' }).end('true');
  }
  if (url.pathname === '/mock-vision/last') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(lastVisionImage));
  if (url.pathname.startsWith('/mock-google/oauth2/')) return mockOauth(res, url.pathname.replace('/mock-google', ''), await readText(req));
  if (url.pathname.startsWith('/mock-google/')) {
    const isDriveWrite = req.method === 'POST' && (url.pathname.includes('/upload/') || url.pathname.endsWith('/drive/v3/files'));
    return mockGoogle(req, res, url, isDriveWrite ? await readText(req) : req.method === 'POST' ? await readBody(req) : {});
  }
  if (url.pathname === '/mock-perf/config' && req.method === 'POST') {
    perfConfig = { ...PERF_DEFAULTS, ...(await readBody(req)) };
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(perfConfig));
  }
  if (url.pathname === '/mock-perf/reset') {
    perfConfig = { ...PERF_DEFAULTS };
    return res.writeHead(200, { 'content-type': 'application/json' }).end('true');
  }
  // Chat-completion requests received (PERF-13 e2e: a native route makes none). Read with GET, cleared with /reset.
  if (url.pathname === '/mock-model/requests') {
    const key = url.searchParams.get('key');
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ count: key === null ? chatRequests : (chatRequestsByKey.get(key) ?? 0) }));
  }
  if (url.pathname === '/mock-model/requests/reset') {
    const key = url.searchParams.get('key');
    if (key !== null) {
      chatRequestsByKey.delete(key);
      return res.writeHead(200, { 'content-type': 'application/json' }).end('true');
    }
    chatRequests = 0;
    chatRequestsByKey.clear();
    return res.writeHead(200, { 'content-type': 'application/json' }).end('true');
  }
  if (url.pathname === '/mock-native/requests') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(nativeRequests));
  if (url.pathname === '/mock-native/reset') {
    nativeRequests = [];
    return res.writeHead(200, { 'content-type': 'application/json' }).end('true');
  }
  if (url.pathname === '/api/chat' && req.method === 'POST') return nativeChat(req, res, await readBody(req));
  if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
    chatRequests++;
    const key = bearerKey(req);
    if (key) chatRequestsByKey.set(key, (chatRequestsByKey.get(key) ?? 0) + 1);
    const reqBody = await readBody(req);
    const out = decide(reqBody);
    const send = (b) => {
      if (!res.writableEnded && !res.destroyed) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(b));
    };
    if (out.delayMs) {
      const t = setTimeout(() => send(out.body), out.delayMs);
      req.on('close', () => clearTimeout(t));
    } else if (perfConfig.stream && reqBody.stream) streamReply(req, res, reqBody, out);
    else if (perfConfig.firstTokenDelayMs) {
      const t = setTimeout(() => send(withPerfFields(reqBody, out)), perfConfig.firstTokenDelayMs);
      req.on('close', () => clearTimeout(t));
    } else send(withPerfFields(reqBody, out));
    return;
  }
  // #279: delayed and redirected navigations to a fixture page ("/slow/contact.html?ms=1500", "/redirect/contact.html").
  const delayed = /^\/(slow|redirect)\/([\w.-]+\.html)$/.exec(url.pathname);
  if (delayed) {
    const ms = Math.min(Number(url.searchParams.get('ms') ?? (delayed[1] === 'slow' ? 1500 : 300)) || 0, 10_000);
    const t = setTimeout(() => {
      if (delayed[1] === 'redirect') res.writeHead(302, { location: `/${delayed[2]}` }).end();
      else readFile(join(root, delayed[2])).then((body) => res.writeHead(200, { 'content-type': 'text/html' }).end(body), () => res.writeHead(404).end('not found'));
    }, ms);
    req.on('close', () => clearTimeout(t));
    return;
  }
  const path = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
  try {
    const body = await readFile(join(root, path === '/' ? 'index.html' : path));
    res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' });
    res.end(path === '/frames.html' ? body.toString('utf8')
      .replaceAll('__BIA_FIXTURE_PORT__', String(port))
      .replaceAll('__BIA_FIXTURE_OTHER_HOST__', otherHost) : body);
  } catch {
    res.writeHead(404).end('not found');
  }
}

createServer(handle).listen(port, '127.0.0.1', () => console.log(`fixtures on http://127.0.0.1:${port}`));
// QA Chromium resolves bia-ungranted.test to the primary fixture listener. Normal
// E2E retains the original second loopback origin for embedded-frame tests.
if (!qa) createServer(handle)
  .listen(port, '127.0.0.2', () => console.log(`fixtures on http://127.0.0.2:${port}`))
  .on('error', (e) => console.warn(`127.0.0.2 unavailable: ${e.message}`));
