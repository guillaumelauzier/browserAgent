// Minimal static server for e2e fixtures plus a scripted mock of an
// OpenAI-compatible /v1/chat/completions endpoint (no dependencies).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const root = join(import.meta.dirname, 'fixtures');
const port = Number(process.env.PORT ?? 4173);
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

function decide(body) {
  const tools = (body.tools ?? []).map((t) => t.function.name);
  const last = body.messages.at(-1)?.content ?? '';
  const r = !tools.length && research(body);
  if (r) return r;
  if (tools.includes('submit_task')) {
    const instruction = last.match(/Instruction:\n(.*)/)?.[1]?.trim() ?? last;
    return toolReply('submit_task', { goal: instruction, inputs: {}, constraints: [], success_criteria: [] });
  }
  if (tools.includes('submit_plan')) {
    return toolReply('submit_plan', { steps: [{ id: 's1', kind: 'subgoal', description: 'Work on the counter page' }] });
  }
  if (!tools.length) return textReply('Mock summary: the task finished.');
  const goal = last.match(/^TASK GOAL: (.*)$/m)?.[1] ?? '';
  const history = last.split('RECENT HISTORY')[1]?.split('\n\n')[0] ?? '';
  const actions = (history.match(/ ACTION /g) ?? []).length;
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
  if (goal.includes('COUNTER')) {
    const ref = refOf(last, 'Increment');
    if (!ref) return toolReply('give_up', { reason: 'Increment button not found' });
    return actions < 3 ? toolReply('click', { ref }) : toolReply('step_done', { evidence: 'Clicked Increment three times, each verified.' });
  }
  return toolReply('give_up', { reason: 'unknown scenario' });
}

/* ---------------- Mock Google Sheets / Drive API ---------------- */

let spreadsheets = {};

function parseRange(range) {
  const m = range.match(/^'((?:[^']|'')*)'!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/);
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

function mockGoogle(req, res, url, body) {
  const send = (status, b) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(b));
  const p = url.pathname.replace('/mock-google', '');
  if (p === '/reset') {
    spreadsheets = body;
    return send(200, {});
  }
  if (p === '/state') return send(200, spreadsheets);
  if (req.headers.authorization !== 'Bearer e2e-token') return send(401, { error: { message: 'bad token' } });
  if (p === '/drive/v3/files') return send(200, { files: Object.entries(spreadsheets).map(([id, s]) => ({ id, name: s.title })) });
  const m = p.match(/^\/sheets\/v4\/spreadsheets\/([^/]+)(\/values\/(.+)|\/values:batchUpdate)?$/);
  const book = m && spreadsheets[decodeURIComponent(m[1])];
  if (!book) return send(404, { error: { message: 'Requested entity was not found.' } });
  if (!m[2]) {
    return send(200, {
      spreadsheetId: m[1],
      properties: { title: book.title },
      sheets: book.sheets.map((s, i) => ({ properties: { sheetId: s.sheetId, title: s.title, index: i, gridProperties: { rowCount: Math.max(1000, s.values.length), columnCount: 26 } } })),
    });
  }
  if (m[2] === '/values:batchUpdate') {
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
      n++;
    }
    return send(200, { totalUpdatedCells: n });
  }
  const r = parseRange(decodeURIComponent(m[3]));
  const sheet = r && book.sheets.find((s) => s.title === r.sheet);
  if (!sheet) return send(400, { error: { message: 'Unable to parse range' } });
  const rows = sheet.values.slice(r.r1 - 1, r.r2).map((row) => Array.from({ length: r.c2 - r.c1 + 1 }, (_, i) => row[r.c1 - 1 + i] ?? ''));
  return send(200, { range: m[3], majorDimension: 'ROWS', values: trimGrid(rows) });
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  if (url.pathname.startsWith('/mock-google/')) return mockGoogle(req, res, url, req.method === 'POST' ? await readBody(req) : {});
  if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
    const out = decide(await readBody(req));
    const send = (b) => {
      if (!res.writableEnded && !res.destroyed) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(b));
    };
    if (out.delayMs) {
      const t = setTimeout(() => send(out.body), out.delayMs);
      req.on('close', () => clearTimeout(t));
    } else send(out);
    return;
  }
  const path = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
  try {
    const body = await readFile(join(root, path === '/' ? 'index.html' : path));
    res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
}).listen(port, '127.0.0.1', () => console.log(`fixtures on http://127.0.0.1:${port}`));
