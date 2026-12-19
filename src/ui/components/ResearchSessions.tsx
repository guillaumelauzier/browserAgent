import { useEffect, useState } from 'react';
import { RESEARCH_PLATFORMS, type ResearchPlatform, type ResearchSessionInput, type ResearchSessionView, type SessionRole, type SessionTransport } from '../../research/types';
import { PLATFORMS } from '../../research/platforms';
import { TOKEN_ESTIMATORS } from '../../research/tokens';
import { DEFAULT_RESEARCH_TIMEOUT_MS, MAX_REQUEST_TIMEOUT_MS, MIN_REQUEST_TIMEOUT_MS } from '../../research/limits';
import { request } from '../api/client';
import { Badge, Button, Card, Field, Input, Select, TextArea, Toggle } from './primitives';
import { providerOriginPattern } from './ProviderSettings';

interface Draft {
  name: string;
  platform: ResearchPlatform;
  role: SessionRole;
  transport: SessionTransport;
  conversationUrl: string;
  baseUrl: string;
  model: string;
  /** Request timeout in seconds (#6). */
  timeoutSec: string;
  /** Context budget in characters; empty for none (#6). */
  contextBudget: string;
  /** Context budget in estimated tokens; empty for none (#133). */
  contextBudgetTokens: string;
  apiKey: string;
  consent: boolean;
  enabled: boolean;
  notes: string;
}

const blank = (): Draft => ({
  name: '',
  platform: 'gemini',
  role: 'researcher',
  transport: 'api',
  conversationUrl: '',
  baseUrl: PLATFORMS.gemini.defaultApiBaseUrl ?? '',
  model: '',
  timeoutSec: String(DEFAULT_RESEARCH_TIMEOUT_MS / 1000),
  contextBudget: '',
  contextBudgetTokens: '',
  apiKey: '',
  consent: false,
  enabled: true,
  notes: '',
});

const fromView = (v: ResearchSessionView): Draft => ({
  name: v.name,
  platform: v.platform,
  role: v.role,
  transport: v.transport,
  conversationUrl: v.conversationUrl ?? '',
  baseUrl: v.api?.baseUrl ?? PLATFORMS[v.platform].defaultApiBaseUrl ?? '',
  model: v.api?.model ?? '',
  timeoutSec: String(Math.round((v.api?.timeoutMs ?? DEFAULT_RESEARCH_TIMEOUT_MS) / 1000)),
  contextBudget: v.api?.contextBudgetChars ? String(v.api.contextBudgetChars) : '',
  contextBudgetTokens: v.api?.contextBudgetTokens ? String(v.api.contextBudgetTokens) : '',
  apiKey: '',
  consent: v.consented,
  enabled: v.enabled,
  notes: v.notes ?? '',
});

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Settings → Research sessions (Milestone 6, phase 6.1). */
export function ResearchSessions() {
  const [sessions, setSessions] = useState<ResearchSessionView[]>([]);
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [draft, setDraft] = useState<Draft>(blank);
  const [status, setStatus] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () => request({ type: 'researchSessionsList' }).then(setSessions).catch((e: unknown) => setStatus({ tone: 'error', text: errText(e) }));
  useEffect(() => void load(), []);

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const setPlatform = (p: ResearchPlatform) =>
    setDraft((d) => {
      const wasDefault = !d.baseUrl || d.baseUrl === PLATFORMS[d.platform].defaultApiBaseUrl;
      return { ...d, platform: p, baseUrl: wasDefault ? (PLATFORMS[p].defaultApiBaseUrl ?? '') : d.baseUrl };
    });

  const open = (v?: ResearchSessionView) => {
    setStatus(null);
    setEditing(v ? v.id : 'new');
    setDraft(v ? fromView(v) : blank());
  };

  const current = editing && editing !== 'new' ? sessions.find((s) => s.id === editing) : undefined;
  const apiOrigin = draft.transport === 'api' ? originOf(draft.baseUrl) : null;

  const save = () => {
    setStatus(null);
    const input: ResearchSessionInput = {
      name: draft.name,
      platform: draft.platform,
      role: draft.role,
      transport: draft.transport,
      conversationUrl: draft.conversationUrl,
      enabled: draft.enabled,
      notes: draft.notes,
      ...(draft.transport === 'api' || current?.api ? { api: { baseUrl: draft.baseUrl, model: draft.model, timeoutMs: Number(draft.timeoutSec) * 1000, contextBudgetChars: draft.contextBudget.trim() ? Number(draft.contextBudget) : 0, contextBudgetTokens: draft.contextBudgetTokens.trim() ? Number(draft.contextBudgetTokens) : 0 } } : {}),
      ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
      consent: draft.consent,
    };
    // Host access for the API must be requested synchronously inside the click.
    const pattern = draft.transport === 'api' ? providerOriginPattern(draft.baseUrl) : null;
    const granted = pattern && draft.enabled ? chrome.permissions.request({ origins: [pattern] }) : Promise.resolve(true);
    setBusy(true);
    void granted
      .then(async (ok) => {
        if (!ok) throw new Error(`Access to ${apiOrigin} is needed to reach this API.`);
        if (editing === 'new') await request({ type: 'researchSessionCreate', input });
        else await request({ type: 'researchSessionUpdate', id: editing!, patch: input });
        setEditing(null);
        setStatus({ tone: 'ok', text: 'Saved.' });
        await load();
      })
      .catch((e: unknown) => setStatus({ tone: 'error', text: errText(e) }))
      .finally(() => setBusy(false));
  };

  const act = async (fn: () => Promise<unknown>, done?: string) => {
    setStatus(null);
    setBusy(true);
    try {
      await fn();
      if (done) setStatus({ tone: 'ok', text: done });
      await load();
    } catch (e) {
      setStatus({ tone: 'error', text: errText(e) });
    } finally {
      setBusy(false);
    }
  };

  const remove = (v: ResearchSessionView) => {
    if (!confirm(`Delete the research session "${v.name}"? Its stored API key is deleted too.`)) return;
    void act(() => request({ type: 'researchSessionDelete', id: v.id }), 'Deleted.');
    if (editing === v.id) setEditing(null);
  };

  return (
    <Card title="Research sessions" actions={editing ? null : <Button size="sm" onClick={() => open()}>Add session</Button>}>
      <p className="muted small">
        Models used by multi-model research. One coordinator hands out questions; researchers answer them. API sessions use the platform's official API with your key. Manual sessions open your
        conversation link and you paste the answer back.
      </p>
      {sessions.length === 0 && !editing && <div className="muted">No research sessions yet.</div>}
      <ul className="sessions" data-testid="research-sessions">
        {sessions.map((v) => (
          <li key={v.id} data-testid="research-session">
            <div className="row between">
              <strong>{v.name}</strong>
              <span className="row">
                <Badge tone={v.role === 'coordinator' ? 'accent' : 'neutral'}>{v.role}</Badge>
                <Badge>{v.transport === 'api' ? 'API' : 'Manual'}</Badge>
                {!v.enabled && <Badge tone="warning">disabled</Badge>}
              </span>
            </div>
            <div className="muted small">
              {PLATFORMS[v.platform].label}
              {v.api && v.transport === 'api' && ` · ${v.api.model} · ${originOf(v.api.baseUrl) ?? ''}`}
              {v.transport === 'api' && (v.hasApiKey ? ` · key ${v.apiKeyHint}` : ' · no key')}
            </div>
            {v.lastCheck && (
              <div className={`small ${v.lastCheck.ok ? 'muted' : 'result-error'}`} data-testid="session-check">
                {v.lastCheck.ok ? `Connected in ${v.lastCheck.latencyMs} ms` : `Test failed: ${v.lastCheck.message ?? 'unknown error'}`}
              </div>
            )}
            <div className="row end">
              {v.conversationUrl && (
                <Button size="sm" variant="ghost" onClick={() => void chrome.tabs.create({ url: v.conversationUrl! })}>
                  Open conversation
                </Button>
              )}
              {v.transport === 'api' && (
                <Button size="sm" variant="ghost" disabled={busy || !v.consented} onClick={() => void act(() => request({ type: 'researchSessionTest', id: v.id }))}>
                  Test
                </Button>
              )}
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => open(v)}>
                Edit
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => remove(v)}>
                Delete
              </Button>
            </div>
          </li>
        ))}
      </ul>

      {editing && (
        <div className="session-form" data-testid="session-form">
          <Field label="Name">
            <Input value={draft.name} onChange={(e) => set('name', e.target.value)} aria-label="Session name" maxLength={60} />
          </Field>
          <div className="row">
            <Field label="Platform">
              <Select value={draft.platform} onChange={(e) => setPlatform(e.target.value as ResearchPlatform)} aria-label="Platform">
                {RESEARCH_PLATFORMS.map((p) => (
                  <option key={p} value={p}>
                    {PLATFORMS[p].label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Role">
              <Select value={draft.role} onChange={(e) => set('role', e.target.value as SessionRole)} aria-label="Role">
                <option value="researcher">Researcher</option>
                <option value="coordinator">Coordinator</option>
              </Select>
            </Field>
          </div>
          <Field label="How to reach it">
            <div className="segmented" role="radiogroup">
              {(['api', 'manual'] as const).map((t) => (
                <label key={t}>
                  <input type="radio" name="transport" checked={draft.transport === t} onChange={() => set('transport', t)} />
                  {t === 'api' ? 'Official API' : 'Manual relay'}
                </label>
              ))}
            </div>
          </Field>
          <Field label="Conversation URL" hint={draft.transport === 'manual' ? 'Required: opened so you can paste prompts and copy answers.' : 'Optional: for your reference.'}>
            <Input value={draft.conversationUrl} onChange={(e) => set('conversationUrl', e.target.value)} placeholder="https://…" aria-label="Conversation URL" />
          </Field>
          {draft.transport === 'api' && (
            <>
              <Field label="API base URL" hint="OpenAI-compatible endpoint. The default is the platform's documented one.">
                <Input value={draft.baseUrl} onChange={(e) => set('baseUrl', e.target.value)} aria-label="API base URL" />
              </Field>
              <Field label="Model" hint="The model name from the platform's API documentation.">
                <Input value={draft.model} onChange={(e) => set('model', e.target.value)} aria-label="Model name" />
              </Field>
              <div className="row">
                <Field label="Request timeout (s)" hint={`How long one request waits for its answer (${MIN_REQUEST_TIMEOUT_MS / 1000}–${MAX_REQUEST_TIMEOUT_MS / 1000} s). After it, the result is uncertain and never re-sent automatically.`}>
                  <Input inputMode="numeric" value={draft.timeoutSec} onChange={(e) => set('timeoutSec', e.target.value)} aria-label="Request timeout in seconds" />
                </Field>
                <Field label="Context budget (characters)" hint="Optional. A request longer than this (with the replayed conversation) is not sent; nothing is shortened.">
                  <Input inputMode="numeric" value={draft.contextBudget} onChange={(e) => set('contextBudget', e.target.value)} aria-label="Context budget in characters" />
                </Field>
                <Field
                  label="Context budget (tokens, estimated)"
                  hint={
                    TOKEN_ESTIMATORS[draft.platform]
                      ? `Optional. Estimated locally with a conservative ${TOKEN_ESTIMATORS[draft.platform]!.label} heuristic; a request estimated over this is not sent.`
                      : 'Not available for a custom platform: use the budget in characters.'
                  }
                >
                  <Input inputMode="numeric" value={draft.contextBudgetTokens} onChange={(e) => set('contextBudgetTokens', e.target.value)} aria-label="Context budget in tokens" />
                </Field>
              </div>
              <Field label="API key" hint={current?.hasApiKey ? `Stored on this device (${current.apiKeyHint}). Leave blank to keep it.` : 'Stored only on this device, never shown again.'}>
                <Input type="password" autoComplete="off" value={draft.apiKey} onChange={(e) => set('apiKey', e.target.value)} aria-label="Session API key" />
              </Field>
              <Toggle
                checked={draft.consent}
                onChange={(v) => set('consent', v)}
                label="Allow sending research prompts"
                description={`Research questions, and other models' answers handed to this one, are sent to ${apiOrigin ?? 'this API'}.`}
              />
            </>
          )}
          <Toggle checked={draft.enabled} onChange={(v) => set('enabled', v)} label="Enabled" />
          <Field label="Notes">
            <TextArea value={draft.notes} onChange={(e) => set('notes', e.target.value)} rows={2} aria-label="Notes" />
          </Field>
          <div className="row end">
            {current?.hasApiKey && draft.transport === 'api' && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(() => request({ type: 'researchSessionUpdate', id: current.id, patch: { apiKey: '' } }), 'API key removed.')}>
                Remove key
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" disabled={busy || !draft.name.trim()} onClick={save}>
              Save session
            </Button>
          </div>
        </div>
      )}
      {status && (
        <div className={status.tone === 'ok' ? 'muted small' : 'result-error small'} role="status">
          {status.text}
        </div>
      )}
    </Card>
  );
}
