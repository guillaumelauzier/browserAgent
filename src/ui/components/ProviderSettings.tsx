import { useEffect, useState } from 'react';
import type { ProviderConfigView } from '../../agent/types';
import { request } from '../api/client';
import { Button, Card, Field, Input, Select, Toggle } from './primitives';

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
  const [status, setStatus] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const apply = (v: ProviderConfigView) => {
    setView(v);
    setBaseUrl(v.baseUrl);
    setModel(v.model);
    setVision(v.supportsVision);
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
    // Must be called synchronously inside the click so Chrome treats it as a user gesture.
    const granted = chrome.permissions.request({ origins: [pattern] });
    setBusy(true);
    void granted
      .then(async (ok) => {
        if (!ok) throw new Error(`Access to ${new URL(baseUrl).hostname} is needed to reach the model.`);
        const patch = { baseUrl, model, supportsVision: vision, ...(apiKey ? { apiKey } : {}) };
        apply(await request({ type: 'updateProvider', patch }));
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

  const removeKey = async () => {
    apply(await request({ type: 'updateProvider', patch: { apiKey: '' } }));
    setStatus({ tone: 'ok', text: 'API key removed.' });
  };

  return (
    <Card title="Model provider">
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
      <Field label="Model">
        <Input value={model} onChange={(e) => setModel(e.target.value)} placeholder="model name" aria-label="Model" />
      </Field>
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
