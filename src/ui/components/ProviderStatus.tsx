import { useCallback, useEffect, useState } from 'react';
import type { ProviderStatusView as StatusView } from '../../agent/providers/ProviderHealth';
import { request } from '../api/client';
import { Badge, Button } from './primitives';

type Tone = 'success' | 'warning' | 'danger' | 'neutral';

const LABEL: Record<StatusView['status'], { text: string; tone: Tone }> = {
  ready: { text: 'Ready', tone: 'success' },
  remote: { text: 'Cloud provider', tone: 'neutral' },
  not_configured: { text: 'Not configured', tone: 'warning' },
  not_running: { text: 'Server not running', tone: 'danger' },
  origin_blocked: { text: 'Extension not allowed', tone: 'danger' },
  model_missing: { text: 'Model not installed', tone: 'danger' },
  no_tools: { text: 'No tool calling', tone: 'danger' },
  loading: { text: 'Loading model', tone: 'warning' },
  error: { text: 'Problem', tone: 'danger' },
};

const SERVER: Record<string, string> = { ollama: 'Ollama', llamacpp: 'llama.cpp', local: 'Local server', remote: 'Cloud' };

/** Pure view of the model connection: what runs where, whether it can serve a task, and what to do if not. */
export function ProviderStatusPanel({ view: v, busy, onRecheck }: { view: StatusView; busy?: boolean; onRecheck?: () => void }) {
  const l = LABEL[v.status];
  const facts = [
    v.kind && SERVER[v.kind] ? `${SERVER[v.kind]}${v.serverVersion ? ` ${v.serverVersion}` : ''}` : '',
    v.model ?? '',
    v.supportsTools === true ? 'tool calling' : '',
    v.supportsThinking ? 'reasoning' : '',
    // Both figures (#144): what the model supports and what the server actually allocated.
    v.contextLength ? `model context ${v.contextLength.toLocaleString('en')}` : '',
    v.runtimeContext ? `${v.loaded ? 'loaded' : 'runs'} with ${v.runtimeContext.toLocaleString('en')}` : '',
    v.localOnly ? 'local only' : '',
  ].filter(Boolean);
  return (
    <div className="provider-status" data-testid="provider-status" data-status={v.status}>
      <div className="row">
        <Badge tone={l.tone}>{l.text}</Badge>
        <span className="muted small">{facts.join(' · ')}</span>
        {onRecheck && v.kind !== 'remote' && v.status !== 'not_configured' && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={onRecheck}>
            Check again
          </Button>
        )}
      </div>
      {v.problems.length > 0 && (
        <div className="small result-error" role="status" data-testid="provider-status-problems">
          {v.problems.join(' ')}
        </div>
      )}
      {v.notes?.length ? (
        <div className="small muted" data-testid="provider-status-notes">
          {v.notes.join(' ')}
        </div>
      ) : null}
    </div>
  );
}

/** Loads the connection status, re-checks on demand and every `intervalMs` while shown (local servers only; never a prompt). */
export function ProviderStatus({ intervalMs = 30_000, refreshKey }: { intervalMs?: number; refreshKey?: unknown }) {
  const [view, setView] = useState<StatusView | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async (force: boolean) => {
    setBusy(true);
    try {
      setView(await request({ type: 'providerStatus', force }));
    } catch {
      setView(null);
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    void load(false);
    const t = setInterval(() => void load(false), intervalMs);
    return () => clearInterval(t);
  }, [load, intervalMs, refreshKey]);
  if (!view) return null;
  return <ProviderStatusPanel view={view} busy={busy} onRecheck={() => void load(true)} />;
}
