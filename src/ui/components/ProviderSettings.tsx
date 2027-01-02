import type { ToolDiagnosticReport } from '../../agent/providers/toolCallDiagnostic';
import { useEffect, useState } from 'react';
import type { ProviderConfigView } from '../../agent/types';
import type { LocalModelInfo, LocalModelList } from '../../agent/providers/localProviders';
import type { ProviderTestResult } from '../../agent/providers/providerFactory';
import { request } from '../api/client';
import { Button, Card, Field, Input, Select, Toggle } from './primitives';
import { ProviderStatus } from './ProviderStatus';

/** Loopback hosts: a local model server. Mirrors detectLocalProvider (kept UI-side to avoid a round trip). */
export function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    const h = new URL(baseUrl).hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h.endsWith('.localhost');
  } catch {
    return false;
  }
}

/** One dropdown line for an installed model: name, size, and whether it can drive the agent. */
export function modelLabel(m: LocalModelInfo): string {
  const facts = [m.parameterSize, m.supportsTools === true ? 'tools' : m.supportsTools === false ? 'no tool calling' : '', m.supportsThinking ? 'reasoning' : '', m.supportsVision ? 'images' : ''].filter(Boolean);
  return facts.length ? `${m.name} (${facts.join(', ')})` : m.name;
}

const PRESETS = [
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  { label: 'Ollama (local)', baseUrl: 'http://localhost:11434/v1' },
  { label: 'llama.cpp server (local)', baseUrl: 'http://localhost:8080/v1' },
  { label: 'LM Studio (local)', baseUrl: 'http://localhost:1234/v1' },
];

/** Host permission pattern for the provider's origin. Match patterns cannot carry ports. */
export function providerOriginPattern(baseUrl: string): string | null {
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return `${u.protocol}//${u.hostname}/*`;
  } catch {
    return null;
  }
}

/** What "Test connection" shows. A check that stopped before the request is never called connected. */
export function connectionResult({ latencyMs, probe: p }: Pick<ProviderTestResult, 'latencyMs' | 'probe'>): { tone: 'ok' | 'error'; text: string } {
  if (p && p.status !== 'ready') return { tone: 'error', text: p.problems.join(' ') || 'The local model server is not ready.' };
  const facts = p ? [p.supportsTools === true ? 'tool calling supported' : 'tool support unknown', ...(p.contextLength ? [`context ${p.contextLength} tokens`] : [])] : [];
  return { tone: p?.problems.length ? 'error' : 'ok', text: `Connected in ${latencyMs} ms.${facts.length ? ` ${facts.join(', ')}.` : ''}${p?.problems.length ? ` ${p.problems.join(' ')}` : ''}` };
}

export function ProviderSettings() {
  const [view, setView] = useState<ProviderConfigView | null>(null);
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [vision, setVision] = useState(false);
  const [timeoutS, setTimeoutS] = useState('60');
  const [reasoning, setReasoning] = useState<'default' | 'off' | 'auto'>('auto');
  const [planningS, setPlanningS] = useState('');
  const [inferenceS, setInferenceS] = useState('');
  const [firstTokenS, setFirstTokenS] = useState('');
  const [idleS, setIdleS] = useState('');
  const [stream, setStream] = useState(true);
  const [localOnly, setLocalOnly] = useState(false);
  const [models, setModels] = useState<LocalModelList | null>(null);
  const [saved, setSaved] = useState(0);
  const [status, setStatus] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [toolTest, setToolTest] = useState<ToolDiagnosticReport | null>(null);

  const apply = (v: ProviderConfigView) => {
    setView(v);
    setBaseUrl(v.baseUrl);
    setModel(v.model);
    setVision(v.supportsVision);
    setTimeoutS(String(Math.round(v.timeoutMs / 1000)));
    setReasoning(v.reasoning ?? 'auto');
    const sec = (ms?: number) => (ms ? String(Math.round(ms / 1000)) : '');
    setPlanningS(sec(v.timeouts?.planningMs));
    setInferenceS(sec(v.timeouts?.inferenceMs));
    setFirstTokenS(sec(v.timeouts?.firstTokenMs));
    setIdleS(sec(v.timeouts?.idleMs));
    setStream(v.stream !== false);
    setLocalOnly(v.localOnly === true);
    setApiKey('');
  };
  useEffect(() => {
    request({ type: 'getProvider' }).then(apply).catch(() => undefined);
  }, []);

  const save = () => {
    setStatus(null);
    const pattern = providerOriginPattern(baseUrl);
    if (!pattern) {
      setStatus({ tone: 'error', text: 'Enter a valid http(s) base URL.' });
      return;
    }
    if (localOnly && !isLocalBaseUrl(baseUrl)) {
      setStatus({ tone: 'error', text: 'Local-only inference is on: choose a server on this machine (localhost), or turn local-only off.' });
      return;
    }
    // Must be called synchronously inside the click so Chrome treats it as a user gesture.
    const granted = chrome.permissions.request({ origins: [pattern] });
    setBusy(true);
    void granted
      .then(async (ok) => {
        if (!ok) throw new Error(`Access to ${new URL(baseUrl).hostname} is needed to reach the model.`);
        const timeoutMs = Math.round(Number(timeoutS) * 1000) || 60_000;
        const ms = (v: string) => (Number(v) > 0 ? Math.round(Number(v) * 1000) : undefined);
        const timeouts = { planningMs: ms(planningS), inferenceMs: ms(inferenceS), firstTokenMs: ms(firstTokenS), idleMs: ms(idleS) };
        const patch = { baseUrl, model, supportsVision: vision, timeoutMs, reasoning, localOnly, stream, timeouts, ...(apiKey ? { apiKey } : {}) };
        apply(await request({ type: 'updateProvider', patch }));
        setSaved((n) => n + 1);
        setStatus({ tone: 'ok', text: 'Saved.' });
      })
      .catch((e: unknown) => setStatus({ tone: 'error', text: e instanceof Error ? e.message : String(e) }))
      .finally(() => setBusy(false));
  };

  const test = async () => {
    setStatus(null);
    setBusy(true);
    try {
      setStatus(connectionResult(await request({ type: 'testProvider' })));
    } catch (e) {
      setStatus({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  /** One synthetic tool request, shown stage by stage (#144): capability, request, response, tool call, arguments, execution. */
  const testTools = async () => {
    setStatus(null);
    setToolTest(null);
    setBusy(true);
    try {
      setToolTest(await request({ type: 'testToolCalling' }));
    } catch (e) {
      setStatus({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  /** Installed-model discovery: asks for access to the local server (a user gesture), then lists its models. Never sends a prompt. */
  const detect = () => {
    setStatus(null);
    const pattern = providerOriginPattern(baseUrl);
    if (!pattern || !isLocalBaseUrl(baseUrl)) {
      setStatus({ tone: 'error', text: 'Model discovery works with a local server: choose the Ollama, llama.cpp or LM Studio preset first.' });
      return;
    }
    const granted = chrome.permissions.request({ origins: [pattern] });
    setBusy(true);
    void granted
      .then(async (ok) => {
        if (!ok) throw new Error(`Access to ${new URL(baseUrl).hostname} is needed to list the installed models.`);
        const list = await request({ type: 'listLocalModels', baseUrl });
        setModels(list);
        if (list.problems.length) setStatus({ tone: 'error', text: list.problems.join(' ') });
        else if (!model && list.models[0]) setModel(list.models.find((m) => m.supportsTools)?.name ?? list.models[0].name);
      })
      .catch((e: unknown) => setStatus({ tone: 'error', text: e instanceof Error ? e.message : String(e) }))
      .finally(() => setBusy(false));
  };

  const removeKey = async () => {
    apply(await request({ type: 'updateProvider', patch: { apiKey: '' } }));
    setStatus({ tone: 'ok', text: 'API key removed.' });
  };

  return (
    <Card title="Model provider">
      <ProviderStatus refreshKey={saved} />
      <Field label="Preset">
        <Select
          value={PRESETS.find((p) => p.baseUrl === baseUrl)?.baseUrl ?? ''}
          onChange={(e) => e.target.value && setBaseUrl(e.target.value)}
          aria-label="Provider preset"
        >
          <option value="">Custom</option>
          {PRESETS.map((p) => (
            <option key={p.baseUrl} value={p.baseUrl}>
              {p.label}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Base URL" hint="Any OpenAI-compatible endpoint that supports tool calling.">
        <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.example.com/v1" aria-label="Base URL" />
      </Field>
      <Field label="Model" hint={isLocalBaseUrl(baseUrl) ? 'Detect lists the models installed on the local server; the agent needs one with tool calling (for example qwen3:8b).' : undefined}>
        {models && models.models.length > 0 ? (
          <Select value={models.models.some((m) => m.name === model) ? model : ''} onChange={(e) => setModel(e.target.value)} aria-label="Installed model">
            <option value="">{models.models.some((m) => m.name === model) ? 'Choose a model' : model ? `${model} (not installed)` : 'Choose a model'}</option>
            {models.models.map((m) => (
              <option key={m.name} value={m.name}>
                {modelLabel(m)}
              </option>
            ))}
          </Select>
        ) : (
          <Input value={model} onChange={(e) => setModel(e.target.value)} placeholder="model name" aria-label="Model" />
        )}
        {isLocalBaseUrl(baseUrl) && (
          <div className="row">
            <Button size="sm" variant="ghost" disabled={busy || !baseUrl} onClick={detect}>
              Detect installed models
            </Button>
            {models && models.models.length > 0 && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setModels(null)}>
                Type a name
              </Button>
            )}
          </div>
        )}
      </Field>
      <Field label="Request timeout (seconds)" hint="The default limit of one model answer. A timed-out local request is never resent. Simple page reads (title, address, text, headings, links, metadata, tabs) use no model at all.">
        <Input type="number" min={5} max={300} value={timeoutS} onChange={(e) => setTimeoutS(e.target.value)} aria-label="Request timeout" />
      </Field>
      <details data-testid="provider-timeouts">
        <summary className="small">Timeouts per phase</summary>
        <Field label="Planning (seconds)" hint="Understanding the instruction and planning. Blank: the request timeout.">
          <Input type="number" min={5} max={300} value={planningS} onChange={(e) => setPlanningS(e.target.value)} aria-label="Planning timeout" />
        </Field>
        <Field label="Inference (seconds)" hint="Each decision during a step, and writing an answer. Blank: the request timeout.">
          <Input type="number" min={5} max={300} value={inferenceS} onChange={(e) => setInferenceS(e.target.value)} aria-label="Inference timeout" />
        </Field>
        <Field label="First token (seconds)" hint="Streamed answers: nothing received within this means the model is still loading or reading the prompt. Blank: 30 s.">
          <Input type="number" min={5} max={300} value={firstTokenS} onChange={(e) => setFirstTokenS(e.target.value)} aria-label="First token timeout" />
        </Field>
        <Field label="Idle (seconds)" hint="Streamed answers: the answer stopped arriving for this long. Blank: 20 s.">
          <Input type="number" min={5} max={300} value={idleS} onChange={(e) => setIdleS(e.target.value)} aria-label="Idle timeout" />
        </Field>
        <Toggle checked={stream} onChange={setStream} label="Stream answers" description="Shows live progress (reasoning, answering) while the model works, and lets a stalled answer be detected early. Browser action time limits are under Agent limits." />
      </details>
      <Field label="Reasoning" hint="Auto: reasoning follows the performance profile (Fast: off; Balanced: off, on for a decision after 2 failed or idle decisions in its step; Advanced: on for understanding, planning and decisions), with the profile's budget. Qwen3 gets its /no_think switch where it is off. A request that reasons past the budget without answering is asked once more with reasoning off. Reasoning is never treated as an action.">
        <Select value={reasoning} onChange={(e) => setReasoning(e.target.value === 'off' ? 'off' : e.target.value === 'default' ? 'default' : 'auto')} aria-label="Reasoning">
          <option value="auto">Auto (recommended)</option>
          <option value="default">Model default (budgeted)</option>
          <option value="off">Off (Qwen3 /no_think)</option>
        </Select>
      </Field>
      <Toggle checked={localOnly} onChange={setLocalOnly} label="Local-only inference" description="Refuse any provider that is not on this machine. Page content is then never sent to a cloud model, and nothing falls back to one when the local server fails." />
      <Field label="API key" hint={view?.hasApiKey ? `Stored on this device (${view.apiKeyHint}). Leave blank to keep it.` : 'Stored only on this device. Leave blank for local servers.'}>
        <Input type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} aria-label="API key" />
      </Field>
      <Toggle checked={vision} onChange={setVision} label="Model accepts images" description="Turn on only if the model supports image input. Screenshots also stay off until you allow them under Privacy." />
      <div className="row end">
        {status && <span className={status.tone === 'ok' ? 'muted small' : 'result-error small'} role="status">{status.text}</span>}
        {view?.hasApiKey && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void removeKey()}>
            Remove key
          </Button>
        )}
        <Button size="sm" disabled={busy || !view?.configured} onClick={() => void test()}>
          Test connection
        </Button>
        <Button size="sm" disabled={busy || !view?.configured} onClick={() => void testTools()} data-testid="test-tool-calling">
          Test tool calling
        </Button>
        <Button size="sm" variant="primary" disabled={busy || !baseUrl || !model} onClick={save}>
          Save
        </Button>
      </div>
      {toolTest && (
        <div data-testid="tool-test-results" data-verdict={toolTest.verdict} className="small">
          <div className={toolTest.verdict === 'works' || toolTest.verdict === 'works_recovered' ? '' : 'result-error'}>
            {TOOL_VERDICT[toolTest.verdict]} {toolTest.advice}
          </div>
          <ul>
            {toolTest.stages.map((st) => (
              <li key={st.id} data-testid={`tool-test-${st.id}`}>
                {st.ok === true ? '✓' : st.ok === false ? '✗' : '–'} {TOOL_STAGE[st.id]}: {st.detail}
              </li>
            ))}
          </ul>
          <div className="muted">Simple page reads (title, address, visible text, headings, links, metadata, open tabs) do not use tool calls or the model.</div>
        </div>
      )}
    </Card>
  );
}

const TOOL_STAGE: Record<ToolDiagnosticReport['stages'][number]['id'], string> = {
  capability: 'Capability',
  request: 'Request',
  response: 'Response',
  tool_call: 'Tool call',
  arguments: 'Arguments',
  execution: 'Execution (local, no page access)',
  native_api: 'Native API comparison',
};
const TOOL_VERDICT: Record<ToolDiagnosticReport['verdict'], string> = {
  works: 'Tool calling works.',
  works_recovered: 'Tool calling works (the call was recovered from the answer text).',
  no_capability: 'The server reports no tool support for this model.',
  request_failed: 'The request failed.',
  invalid_response: 'The answer was not a valid chat completion.',
  call_in_reasoning_only: 'The tool call was written inside the reasoning only.',
  no_tool_call: 'The model answered without a tool call.',
  cut_off: 'The answer was cut off before a tool call.',
  bad_arguments: 'The tool call had wrong arguments.',
};
