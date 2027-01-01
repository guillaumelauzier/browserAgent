import { useEffect, useRef, useState } from 'react';
import type { WorkflowDefinition, WorkflowParameter, WorkflowRun } from '../../../workflows/types';
import { request } from '../../api/client';
import { Badge, Button, Card, Field, Input, Select, TextArea } from '../primitives';
import { errText } from '../research/labels';
import { PROFILE_LABEL } from './labels';

function ParamInput({ p, value, onChange }: { p: WorkflowParameter; value: string; onChange: (v: string) => void }) {
  const label = `${p.name}${p.required ? ' *' : ''}`;
  const hint = [p.description, p.default !== undefined ? `Default: ${String(p.default)}` : undefined, p.type === 'string' ? 'One item per line when used as a list.' : undefined].filter(Boolean).join(' ');
  if (p.type === 'boolean') {
    return (
      <Field label={label} {...(hint && { hint })}>
        <Select aria-label={p.name} value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">(default)</option>
          <option value="true">true</option>
          <option value="false">false</option>
        </Select>
      </Field>
    );
  }
  return (
    <Field label={label} {...(hint && { hint })}>
      {p.type === 'string' ? <TextArea aria-label={p.name} rows={2} value={value} onChange={(e) => onChange(e.target.value)} /> : <Input aria-label={p.name} value={value} onChange={(e) => onChange(e.target.value)} />}
    </Field>
  );
}

/** One workflow: what it may do (sites, budget, profiles) and a run form built from its parameters (M5 phase 5.2). */
export function WorkflowDetail({ workflowId, onStarted }: { workflowId: string; onStarted: (run: WorkflowRun) => void }) {
  const [def, setDef] = useState<WorkflowDefinition | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const starting = useRef(false);

  useEffect(() => {
    setDef(null);
    setValues({});
    setError(null);
    let current = true;
    request({ type: 'wfGet', workflowId }).then((definition) => {
      if (current) setDef(definition);
    }).catch((e: unknown) => { if (current) setError(errText(e)); });
    return () => { current = false; };
  }, [workflowId]);

  const start = async () => {
    if (!def || def.id !== workflowId || starting.current) return;
    starting.current = true;
    setBusy(true);
    setError(null);
    try {
      // Empty fields are left out so the definition's defaults apply; the background checks every value.
      const inputs = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== ''));
      onStarted(await request({ type: 'wfRunStart', workflowId: def.id, version: def.version, inputs }));
    } catch (e) {
      setError(errText(e));
    } finally {
      starting.current = false;
      setBusy(false);
    }
  };

  if (!def || def.id !== workflowId) return <Card title="Workflow">{error ? <div className="small result-error">{error}</div> : <div className="muted small">Loading…</div>}</Card>;
  const b = def.budget;
  return (
    <Card title={`${def.name} · v${def.version}`}>
      <div className="stack" data-testid="wf-detail">
        {def.description && <div className="small">{def.description}</div>}
        <div className="small">
          <span className="muted">Sites: </span>
          {def.allowedDomains?.length ? def.allowedDomains.join(', ') : 'any site your settings allow'}
        </div>
        <div className="small" data-testid="wf-budget">
          <span className="muted">Budget: </span>
          {b ? [b.maxActions !== undefined && `${b.maxActions} actions`, b.maxPages !== undefined && `${b.maxPages} page loads`, b.maxMinutes !== undefined && `${b.maxMinutes} min running`].filter(Boolean).join(' · ') : 'none (global limits apply)'}
        </div>
        {def.domainProfiles?.length ? (
          <div className="row wrap small" data-testid="wf-profiles">
            <span className="muted">Permissions:</span>
            {def.domainProfiles.map((p) => (
              <Badge key={p.domain} tone={p.mode === 'read_only' ? 'success' : 'warning'}>
                {p.domain}: {PROFILE_LABEL[p.mode]}
              </Badge>
            ))}
          </div>
        ) : null}
        {def.parameters.map((p) => (
          <ParamInput key={p.name} p={p} value={values[p.name] ?? ''} onChange={(v) => setValues((m) => ({ ...m, [p.name]: v }))} />
        ))}
        {error && <div className="small result-error" data-testid="wf-start-error">{error}</div>}
        <div className="row end">
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void start()}>
            Run in this tab
          </Button>
        </div>
      </div>
    </Card>
  );
}
