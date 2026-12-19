import { useEffect, useState } from 'react';
import type { ProviderConfigView } from '../../agent/types';
import type { LocalModelInfo, LocalModelList } from '../../agent/providers/localProviders';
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

export function ProviderSettings() {
  const [view, setView] = useState<ProviderConfigView | null>(null);
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [vision, setVision] = useState(false);
  const [timeoutS, setTimeoutS] = useState('60');
  const [reasoning, setReasoning] = useState<'default' | 'off' | 'auto'>('auto');
  const [localOnly, setLocalOnly] = useState(false);
  const [models, setModels] = useState<LocalModelList | null>(null);
  const [saved, setSaved] = useState(0);
  const [status, setStatus] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const apply = (v: ProviderConfigView) => {
    setView(v);
    setBaseUrl(v.baseUrl);
    setModel(v.model);
    setVision(v.supportsVision);
    setTimeoutS(String(Math.round(v.timeoutMs / 1000)));
    setReasoning(v.reasoning ?? 'auto');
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
        const patch = { baseUrl, model, supportsVision: vision, timeoutMs, reasoning, localOnly, ...(apiKey ? { apiKey } : {}) };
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
      const r = await request({ type: 'testProvider' });
      const p = r.probe;
      if (p && (!p.reachable || p.modelAvailable === false)) {
        setStatus({ tone: 'error', text: p.problems.join(' ') });
        return;
      }
      const facts = p ? [p.supportsTools === true ? 'tool calling supported' : p.supportsTools === false ? 'NO tool calling' : 'tool support unknown', ...(p.contextLength ? [`context ${p.contextLength} tokens`] : [])] : [];
      setStatus({ tone: p?.problems.length ? 'error' : 'ok', text: `Connected in ${r.latencyMs} ms.${facts.length ? ` ${facts.join(', ')}.` : ''}${p?.problems.length ? ` ${p.problems.join(' ')}` : ''}` });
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
      <Field label="Request timeout (seconds)" hint="How long one model answer may take. Local models on a laptop can need 60–180 s; a timed-out local request is never resent.">
        <Input type="number" min={5} max={300} value={timeoutS} onChange={(e) => setTimeoutS(e.target.value)} aria-label="Request timeout" />
      </Field>
      <Field label="Reasoning" hint="Qwen3 thinks before it answers. Off sends its /no_think switch: faster tool calls that are not cut off by a long reasoning. Reasoning is never treated as an action either way.">
        <Select value={reasoning} onChange={(e) => setReasoning(e.target.value === 'off' ? 'off' : 'default')} aria-label="Reasoning">
          <option value="default">Model default</option>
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
        <Button size="sm" variant="primary" disabled={busy || !baseUrl || !model} onClick={save}>
          Save
        </Button>
      </div>
    </Card>
  );
}
