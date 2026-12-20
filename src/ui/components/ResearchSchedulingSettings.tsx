/**
 * Settings → Research scheduling (#36, item 63). The owner-editable limits of
 * the researcher-pool scheduler. Every value is checked against fixed bounds
 * in the background before it is stored; nothing here can lift a provider's
 * usage-limit hold or switch accounts.
 */
import { useEffect, useState } from 'react';
import type { ResearcherProvider } from '../../research/orchestration/registry';
import type { SchedulerConfig } from '../../research/orchestration/scheduler';
import type { SchedulerSettingsView } from '../../research/orchestration/schedulerSettings';
import { request } from '../api/client';
import { Button, Card, Field, Input } from './primitives';

const PROVIDERS: { id: ResearcherProvider; label: string }[] = [
  { id: 'perplexity', label: 'Perplexity' },
  { id: 'gemini', label: 'Gemini' },
];

/** Form values as typed (strings, so an empty field is not 0). */
interface Draft {
  maxParallelPerProject: string;
  maxActiveProjects: string;
  maxConcurrentBrowserActions: string;
  maxConcurrentInspections: string;
  maxLocalInference: string;
  budgets: Record<ResearcherProvider, { maxConcurrent: string; maxPerWindow: string; maxConcurrentPerAccount: string }>;
}

const toDraft = (c: SchedulerConfig): Draft => ({
  maxParallelPerProject: String(c.maxParallelPerProject),
  maxActiveProjects: String(c.maxActiveProjects ?? ''),
  maxConcurrentBrowserActions: String(c.maxConcurrentBrowserActions ?? ''),
  maxConcurrentInspections: String(c.maxConcurrentInspections ?? ''),
  maxLocalInference: String(c.maxLocalInference ?? ''),
  budgets: {
    perplexity: { maxConcurrent: String(c.budgets.perplexity.maxConcurrent), maxPerWindow: String(c.budgets.perplexity.maxPerWindow), maxConcurrentPerAccount: c.budgets.perplexity.maxConcurrentPerAccount === undefined ? '' : String(c.budgets.perplexity.maxConcurrentPerAccount) },
    gemini: { maxConcurrent: String(c.budgets.gemini.maxConcurrent), maxPerWindow: String(c.budgets.gemini.maxPerWindow), maxConcurrentPerAccount: c.budgets.gemini.maxConcurrentPerAccount === undefined ? '' : String(c.budgets.gemini.maxConcurrentPerAccount) },
  },
});

const num = (s: string) => (s.trim() === '' ? Number.NaN : Number(s));

/** The request body: the background validates it again and refuses anything out of bounds. */
function fromDraft(d: Draft, base: SchedulerConfig): unknown {
  const budget = (p: ResearcherProvider) => ({
    maxConcurrent: num(d.budgets[p].maxConcurrent),
    maxPerWindow: num(d.budgets[p].maxPerWindow),
    ...(d.budgets[p].maxConcurrentPerAccount.trim() !== '' && { maxConcurrentPerAccount: num(d.budgets[p].maxConcurrentPerAccount) }),
  });
  return { maxParallelPerProject: num(d.maxParallelPerProject), maxActiveProjects: num(d.maxActiveProjects), maxConcurrentBrowserActions: num(d.maxConcurrentBrowserActions), maxConcurrentInspections: num(d.maxConcurrentInspections), maxLocalInference: num(d.maxLocalInference), maxStartsPerTick: base.maxStartsPerTick, budgets: { perplexity: budget('perplexity'), gemini: budget('gemini') } };
}

export function ResearchSchedulingSettings() {
  const [view, setView] = useState<SchedulerSettingsView | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [note, setNote] = useState<string | null>(null);

  const show = (v: SchedulerSettingsView) => {
    setView(v);
    setDraft(toDraft(v.config));
  };
  useEffect(() => {
    void request({ type: 'orchSchedulerGet' })
      .then(show)
      .catch(() => setProblems(['The scheduling settings could not be loaded.']));
  }, []);

  if (!view || !draft) return null;
  const b = view.bounds;
  const setBudget = (p: ResearcherProvider, k: keyof Draft['budgets'][ResearcherProvider], v: string) => setDraft({ ...draft, budgets: { ...draft.budgets, [p]: { ...draft.budgets[p], [k]: v } } });

  const save = async () => {
    setNote(null);
    const r = await request({ type: 'orchSchedulerSet', config: fromDraft(draft, view.config) }).catch(() => ({ ok: false as const, problems: ['The settings could not be saved.'] }));
    if (!r.ok) return setProblems(r.problems);
    setProblems([]);
    show(r.view);
    setNote('Saved. New starts follow these limits; work already running is not stopped.');
  };
  const reset = async () => {
    setNote(null);
    setProblems([]);
    show(await request({ type: 'orchSchedulerReset' }));
    setNote('Back to the defaults.');
  };

  return (
    <Card title="Research scheduling">
      <div className="stack" data-testid="research-scheduling">
        <div className="muted small">
          How much research-pool work may run at once. The default runs a full wave of 4 Perplexity and 4 Gemini researchers together, with up to 8 Perplexity and 8 Gemini conversations active across all projects; extra work queues. Provider usage limits always win: a provider or account that reported a limit stays paused until it resets, whatever these numbers say.
        </div>
        <Field label="Researchers per project at once" hint={`${b.maxParallelPerProject.min}–${b.maxParallelPerProject.max}; default ${view.defaults.maxParallelPerProject}.`}>
          <Input type="number" min={b.maxParallelPerProject.min} max={b.maxParallelPerProject.max} step={1} value={draft.maxParallelPerProject} onChange={(e) => setDraft({ ...draft, maxParallelPerProject: e.target.value })} aria-label="Researchers per project at once" />
        </Field>
        <Field label="Projects active at once" hint={`${b.maxActiveProjects.min}–${b.maxActiveProjects.max}; default ${view.defaults.maxActiveProjects ?? ''}. Other projects wait their turn.`}>
          <Input type="number" min={b.maxActiveProjects.min} max={b.maxActiveProjects.max} step={1} value={draft.maxActiveProjects} onChange={(e) => setDraft({ ...draft, maxActiveProjects: e.target.value })} aria-label="Projects active at once" />
        </Field>
        <div className="grid-2" role="group" aria-label="Browser and local model limits">
          <Field label="Browser actions at once" hint={`Typing and Send in research conversations, all projects; ${b.maxConcurrentBrowserActions.min}–${b.maxConcurrentBrowserActions.max}; default ${view.defaults.maxConcurrentBrowserActions ?? ''}.`}>
            <Input type="number" min={b.maxConcurrentBrowserActions.min} max={b.maxConcurrentBrowserActions.max} step={1} value={draft.maxConcurrentBrowserActions} onChange={(e) => setDraft({ ...draft, maxConcurrentBrowserActions: e.target.value })} aria-label="Browser actions at once" />
          </Field>
          <Field label="Page inspections at once" hint={`Read-only checks of research conversations; ${b.maxConcurrentInspections.min}–${b.maxConcurrentInspections.max}; default ${view.defaults.maxConcurrentInspections ?? ''}; not below browser actions.`}>
            <Input type="number" min={b.maxConcurrentInspections.min} max={b.maxConcurrentInspections.max} step={1} value={draft.maxConcurrentInspections} onChange={(e) => setDraft({ ...draft, maxConcurrentInspections: e.target.value })} aria-label="Page inspections at once" />
          </Field>
          <Field label="Local model calls at once" hint={`Research-layer local inference; ${b.maxLocalInference.min}–${b.maxLocalInference.max}; default ${view.defaults.maxLocalInference ?? ''}. The research loop itself makes no model calls.`}>
            <Input type="number" min={b.maxLocalInference.min} max={b.maxLocalInference.max} step={1} value={draft.maxLocalInference} onChange={(e) => setDraft({ ...draft, maxLocalInference: e.target.value })} aria-label="Local model calls at once" />
          </Field>
        </div>
        {PROVIDERS.map((p) => (
          <div key={p.id} className="grid-2" role="group" aria-label={`${p.label} limits`}>
            <Field label={`${p.label}: running at once`} hint={`All projects; ${b.maxConcurrent.min}–${b.maxConcurrent.max}.`}>
              <Input type="number" min={b.maxConcurrent.min} max={b.maxConcurrent.max} step={1} value={draft.budgets[p.id].maxConcurrent} onChange={(e) => setBudget(p.id, 'maxConcurrent', e.target.value)} aria-label={`${p.label} running at once`} />
            </Field>
            <Field label={`${p.label}: starts per hour`} hint={`All projects; ${b.maxPerWindow.min}–${b.maxPerWindow.max}.`}>
              <Input type="number" min={b.maxPerWindow.min} max={b.maxPerWindow.max} step={1} value={draft.budgets[p.id].maxPerWindow} onChange={(e) => setBudget(p.id, 'maxPerWindow', e.target.value)} aria-label={`${p.label} starts per hour`} />
            </Field>
            <Field label={`${p.label}: per account (optional)`} hint="Running at once on one signed-in account. Empty: no separate cap.">
              <Input type="number" min={b.maxConcurrentPerAccount.min} max={b.maxConcurrentPerAccount.max} step={1} value={draft.budgets[p.id].maxConcurrentPerAccount} onChange={(e) => setBudget(p.id, 'maxConcurrentPerAccount', e.target.value)} aria-label={`${p.label} running at once per account`} />
            </Field>
          </div>
        ))}
        {problems.length > 0 && (
          <ul className="error-text small" role="alert">
            {problems.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        )}
        {note && (
          <div className="small" role="status">
            {note}
          </div>
        )}
        <div className="row end">
          {view.storedInvalid && <span className="warning-text small">The stored settings were not valid; the defaults are used.</span>}
          <Button size="sm" variant="ghost" disabled={view.isDefault} onClick={() => void reset()}>
            Reset to defaults
          </Button>
          <Button size="sm" variant="primary" onClick={() => void save()}>
            Save scheduling
          </Button>
        </div>
      </div>
    </Card>
  );
}
