/**
 * Synthetic Qwen3-style server and page for #144 ("inspect this page" took 11
 * model calls and no browser action). Uses only long-standing public APIs
 * (OpenAI-compatible provider, orchestrator deps), so the same scenario can be
 * run on an earlier commit for a before/after comparison.
 *
 * The scripted model behaves like the owner's live run: it plans five reading
 * steps, answers in Qwen3's format (reasoning in <think> before a native tool
 * call), uses a page-reading tool when one is offered, and otherwise tries an
 * unrelated control (a hidden "Open profile menu" button), remembers notes and
 * gives up on what no tool can read. Prompt tokens are estimated as JSON
 * characters / 4, the way the server's figure would grow with the prompt.
 * Everything here is synthetic (example.test).
 */
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot, ResolvedElement } from '../../src/shared/types/results';

export const FIXTURE_URL = 'https://docs.example.test/start';

const element = (p: Partial<ResolvedElement>): ResolvedElement => ({
  ref: 'e0',
  role: 'link',
  name: '',
  tag: 'a',
  editable: false,
  visible: true,
  inViewport: true,
  box: { x: 0, y: 0, width: 10, height: 10 },
  ...p,
});

export const FIXTURE_PAGE: PageSnapshot = {
  url: FIXTURE_URL,
  title: 'Example Docs — Start',
  documentId: 'doc-1',
  viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0, scrollHeight: 2400, scrollWidth: 1280 },
  elements: [
    element({ ref: 'e1', role: 'link', name: 'Guide', href: 'https://docs.example.test/guide' }),
    element({ ref: 'e2', role: 'button', name: 'Open profile menu', tag: 'button', visible: false, inViewport: false }),
    element({ ref: 'e3', role: 'link', name: 'Partner', href: 'https://partner.example.test/' }),
  ],
  truncated: 0,
  frames: [],
  headings: ['Example Docs', 'Getting started'],
};

export const FIXTURE_INSPECTION = {
  url: FIXTURE_URL,
  title: 'Example Docs — Start',
  lang: 'en',
  meta: { description: 'Synthetic documentation start page.' },
  headings: [
    { level: 1, text: 'Example Docs' },
    { level: 2, text: 'Getting started' },
  ],
  links: [
    { text: 'Guide', href: 'https://docs.example.test/guide', sameOrigin: true },
    { text: 'Partner', href: 'https://partner.example.test/', sameOrigin: false },
  ],
  text: 'Example Docs\nGetting started\nSynthetic visible text.',
};

export const OWNER_LIKE_PLAN = [
  { id: 's1', kind: 'subgoal', description: 'Get the current tab URL and title' },
  { id: 's2', kind: 'subgoal', description: 'Extract the headings of the page' },
  { id: 's3', kind: 'subgoal', description: 'Extract the visible text of the page' },
  { id: 's4', kind: 'subgoal', description: 'Extract the link labels and their destinations' },
  { id: 's5', kind: 'subgoal', description: 'Inspect the page metadata (description)' },
];

const ok = (action: BrowserAction, result?: unknown): ActionResult => ({ success: true, action, verification: { status: 'not_applicable', evidence: [] }, result, durationMs: 1, timestamp: 0 }) as unknown as ActionResult;
const notVisible = (action: BrowserAction): ActionResult =>
  ({ success: false, action, verification: { status: 'failed', evidence: [] }, error: { code: 'ELEMENT_NOT_VISIBLE', message: 'Element is not visible.', retryable: false }, durationMs: 1, timestamp: 0 }) as unknown as ActionResult;

/** Browser side: records every action the agent dispatched. */
export function fixtureBrowser() {
  const actions: BrowserAction[] = [];
  const execute = async (a: BrowserAction): Promise<ActionResult> => {
    if (a.type === 'snapshot') return ok(a, FIXTURE_PAGE);
    actions.push(a);
    switch (a.type) {
      case 'inspectPage' as BrowserAction['type']:
        return ok(a, FIXTURE_INSPECTION);
      case 'extractText':
        return ok(a, { text: FIXTURE_INSPECTION.text, truncated: false });
      case 'listTabs':
        return ok(a, [{ id: 1, url: FIXTURE_URL, title: FIXTURE_PAGE.title, active: true, agentControlled: false }]);
      case 'click':
        return notVisible(a);
      default:
        return ok(a);
    }
  };
  return { actions, execute };
}

interface WireCall {
  name: string;
  args: Record<string, unknown>;
}

/** Qwen3-style answers from a synthetic OpenAI-compatible server. */
export function qwen3Server(opts: { delayMs?: () => Promise<void>; plan?: unknown[] } = {}) {
  const stats = { requests: 0, promptTokens: 0, completionTokens: 0, purposes: [] as string[] };
  const notes = new Map<string, number>();

  const decide = (tools: string[], user: string): WireCall | string => {
    if (tools.includes('submit_task')) {
      stats.purposes.push('interpret');
      return { name: 'submit_task', args: { goal: 'Inspect the current web page', inputs: {}, constraints: [], success_criteria: ['The page is described'] } };
    }
    if (tools.includes('submit_plan')) {
      stats.purposes.push('plan');
      return { name: 'submit_plan', args: { steps: opts.plan ?? OWNER_LIKE_PLAN } };
    }
    if (!tools.length) {
      stats.purposes.push('summary');
      return 'The page "Example Docs — Start" has two headings and two links.';
    }
    stats.purposes.push('decide');
    const step = /CURRENT STEP \([^)]*\): (.*)/.exec(user)?.[1] ?? '';
    const read = /LAST EXTRACTED TEXT/.test(user);
    if (tools.includes('inspect_page')) return read ? { name: 'step_done', args: { evidence: 'Read with inspect_page.' } } : { name: 'inspect_page', args: { include: ['meta', 'headings', 'links', 'text'] } };
    if (/url|title|headings/i.test(step)) return { name: 'step_done', args: { evidence: 'Shown in CURRENT PAGE.' } };
    if (/text/i.test(step)) return read ? { name: 'step_done', args: { evidence: 'Text read.' } } : { name: 'extract_text', args: {} };
    // Links with destinations, metadata: no offered tool reads them; the model wanders.
    const n = (notes.get(step) ?? 0) + 1;
    notes.set(step, n);
    if (n === 1 && tools.includes('click')) return { name: 'click', args: { ref: 'e2', reason: 'The profile menu may list more links.' } };
    if (n <= 3) return { name: 'remember', args: { key: `note_${n}`, value: 'not found yet' } };
    return { name: 'give_up', args: { reason: 'No tool returns link destinations or metadata.' } };
  };

  const fetchFn = async (_url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] };
    stats.requests++;
    const prompt = Math.ceil(JSON.stringify({ m: body.messages, t: body.tools ?? [] }).length / 4);
    stats.promptTokens += prompt;
    await opts.delayMs?.();
    if ((init.signal as AbortSignal | undefined)?.aborted) throw new DOMException('aborted', 'AbortError');
    const tools = (body.tools ?? []).map((t) => t.function.name);
    const user = body.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
    const d = decide(tools, user);
    const completion = 120;
    stats.completionTokens += completion;
    const message =
      typeof d === 'string'
        ? { role: 'assistant', content: `<think>\nSummarise briefly.\n</think>\n\n${d}` }
        : { role: 'assistant', content: '<think>\nI should call one tool for this step.\n</think>\n\n', tool_calls: [{ id: `call_${stats.requests}`, type: 'function', function: { name: d.name, arguments: JSON.stringify(d.args) } }] };
    return new Response(JSON.stringify({ choices: [{ message, finish_reason: typeof d === 'string' ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: prompt, completion_tokens: completion } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetchFn, stats };
}
