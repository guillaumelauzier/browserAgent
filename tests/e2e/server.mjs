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
function decide(body) {
  const tools = (body.tools ?? []).map((t) => t.function.name);
  const last = body.messages.at(-1)?.content ?? '';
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
  if (goal.includes('COUNTER')) {
    const ref = refOf(last, 'Increment');
    if (!ref) return toolReply('give_up', { reason: 'Increment button not found' });
    return actions < 3 ? toolReply('click', { ref }) : toolReply('step_done', { evidence: 'Clicked Increment three times, each verified.' });
  }
  return toolReply('give_up', { reason: 'unknown scenario' });
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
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
