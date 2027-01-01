import { createContext, useContext, useId, useState, type ReactNode } from 'react';
import type { ActionType } from '../../../shared/types/actions';
import { RETRYABLE_CODES } from '../../../workflows/schema';
import {
  ACTION_FIELDS,
  ACTION_TYPES,
  BUDGET_FIELDS,
  changeActionType,
  changeWaitKind,
  DEFINITION_FIELDS,
  defaultInput,
  formatVersion,
  getAt,
  isObject,
  moveAt,
  newParameter,
  newStep,
  numberInput,
  optionalText,
  PARAMETER_FIELDS,
  PARAMETER_TYPES,
  pathText,
  problemId,
  problemsAt,
  PROFILE_FIELDS,
  PROFILE_MODES,
  RETRY_FIELDS,
  setAt,
  setBudgetField,
  setOptionalList,
  shown,
  STEP_FIELDS,
  STEP_KINDS,
  TARGET_FIELDS,
  TARGET_TEXT_FIELDS,
  unknownFields,
  WAIT_KINDS,
  waitFields,
  type ActionFieldKind,
  type FormPath,
  type Json,
  type Problem,
  type StepKind,
} from '../../../workflows/form';
import { Button, Select } from '../primitives';
import { PROFILE_LABEL } from './labels';

/**
 * Form editor for a workflow definition (M5 phase 5.3, issue #4). It edits the
 * definition object directly through the helpers in src/workflows/form.ts, so
 * fields it has no control for are kept and shown read-only. Problems come
 * from the caller, which runs the same validator as Publish.
 */
interface FormContext {
  def: Json;
  problems: readonly Problem[];
  update: (fn: (def: Json) => Json) => void;
  announce: (message: string) => void;
}

const Ctx = createContext<FormContext | null>(null);
const useForm = (): FormContext => {
  const c = useContext(Ctx);
  if (!c) throw new Error('WorkflowForm context missing');
  return c;
};

export const STEP_KIND_LABEL: Record<StepKind, string> = { action: 'Browser action', agent: 'Agent step (uses the model)', if: 'Condition (if / else)', forEach: 'Loop over a list', pauseForUser: 'Pause for a person' };
const OPTIONAL_BOOL_LABEL = { '': '(default)', true: 'yes', false: 'no' } as const;

// ---------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------

function Problems({ path }: { path: FormPath }) {
  const { problems } = useForm();
  const here = problemsAt(problems, path);
  if (!here.length) return null;
  return (
    <ul className="small result-error wf-field-problems" id={problemId(path)} data-testid="wf-field-problem" data-path={pathText(path)}>
      {here.map((p, i) => (
        <li key={i}>{p.message}</li>
      ))}
    </ul>
  );
}

/** An id for a control, plus the attributes linking it to its hint and its problems. */
function useControl(path: FormPath, hint?: string) {
  const id = useId();
  const { problems } = useForm();
  const bad = problemsAt(problems, path).length > 0;
  const describedBy = [hint ? `${id}-hint` : '', bad ? problemId(path) : ''].filter(Boolean).join(' ');
  return { id, ...(bad && { 'aria-invalid': true as const }), ...(describedBy && { 'aria-describedby': describedBy }) };
}

/** A label, its control, a hint and the control's problems. The label names the control by id, so its value never becomes part of the name. */
function Labelled({ label, hint, children, path, id }: { label: string; hint?: string; children: ReactNode; path: FormPath; id: string }) {
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      {children}
      {hint && (
        <span className="field-hint" id={`${id}-hint`}>
          {hint}
        </span>
      )}
      <Problems path={path} />
    </div>
  );
}

function TextField({ label, path, optional, multiline, hint, placeholder }: { label: string; path: FormPath; optional?: boolean; multiline?: boolean; hint?: string; placeholder?: string }) {
  const { def, update } = useForm();
  const inv = useControl(path, hint);
  const value = shown(getAt(def, path));
  const set = (v: string) => update((d) => setAt(d, path, optional ? optionalText(v) : v));
  return (
    <Labelled label={label} path={path} id={inv.id} {...(hint && { hint })}>
      {multiline ? (
        <textarea className="input textarea" rows={2} value={value} placeholder={placeholder} onChange={(e) => set(e.target.value)} {...inv} />
      ) : (
        <input className="input" value={value} placeholder={placeholder} onChange={(e) => set(e.target.value)} {...inv} />
      )}
    </Labelled>
  );
}

function NumberField({ label, path, hint, onText }: { label: string; path: FormPath; hint?: string; onText?: (text: string) => void }) {
  const { def, update } = useForm();
  const inv = useControl(path, hint);
  return (
    <Labelled label={label} path={path} id={inv.id} {...(hint && { hint })}>
      <input className="input" inputMode="numeric" value={shown(getAt(def, path))} onChange={(e) => (onText ? onText(e.target.value) : update((d) => setAt(d, path, numberInput(e.target.value))))} {...inv} />
    </Labelled>
  );
}

/** A required true/false field. */
function CheckField({ label, path, hint }: { label: string; path: FormPath; hint?: string }) {
  const { def, update } = useForm();
  const inv = useControl(path, hint);
  const v = getAt(def, path);
  return (
    <div className="field">
      <label className="wf-check">
        <input type="checkbox" checked={v === true} onChange={(e) => update((d) => setAt(d, path, e.target.checked))} {...inv} />
        <span>{label}</span>
      </label>
      {hint && (
        <span className="field-hint" id={`${inv.id}-hint`}>
          {hint}
        </span>
      )}
      <Problems path={path} />
    </div>
  );
}

/** An optional true/false field: unset means the default applies. */
function OptionalBoolField({ label, path, hint }: { label: string; path: FormPath; hint?: string }) {
  const { def, update } = useForm();
  const inv = useControl(path, hint);
  const v = getAt(def, path);
  const value = v === undefined ? '' : typeof v === 'boolean' ? String(v) : shown(v);
  return (
    <Labelled label={label} path={path} id={inv.id} {...(hint && { hint })}>
      <Select value={value} onChange={(e) => update((d) => setAt(d, path, e.target.value === '' ? undefined : e.target.value === 'true'))} {...inv}>
        {(['', 'true', 'false'] as const).map((k) => (
          <option key={k} value={k}>
            {OPTIONAL_BOOL_LABEL[k]}
          </option>
        ))}
        {value !== '' && value !== 'true' && value !== 'false' && <option value={value}>{value}</option>}
      </Select>
    </Labelled>
  );
}

function ChoiceField({ label, path, options, optional, onPick }: { label: string; path: FormPath; options: readonly (string | readonly [string, string])[]; optional?: boolean; onPick?: (v: string) => void }) {
  const { def, update } = useForm();
  const inv = useControl(path, undefined);
  const value = shown(getAt(def, path));
  const opts = options.map((o) => (typeof o === 'string' ? ([o, o] as const) : o));
  return (
    <Labelled label={label} path={path} id={inv.id}>
      <Select value={value} onChange={(e) => (onPick ? onPick(e.target.value) : update((d) => setAt(d, path, optional && e.target.value === '' ? undefined : e.target.value)))} {...inv}>
        {(optional || value === '') && <option value="">{optional ? '(default)' : 'Choose…'}</option>}
        {opts.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
        {value !== '' && !opts.some(([v]) => v === value) && <option value={value}>{value}</option>}
      </Select>
    </Labelled>
  );
}

/** Fields the form has no control for: shown read-only, kept as they are. */
function OtherFields({ path, known }: { path: FormPath; known: readonly string[] }) {
  const { def, problems } = useForm();
  const extra = unknownFields(getAt(def, path), known);
  if (!extra.length) return null;
  const msgs = extra.flatMap(([k]) => problemsAt(problems, [...path, k]).map((p) => `${k}: ${p.message}`));
  return (
    <div className="field wf-other" data-testid="wf-other-fields">
      <span className="field-label">Other fields (kept as they are; edit them in the JSON tab)</span>
      <pre className="mono small wf-readonly" aria-readonly="true" tabIndex={0}>
        {JSON.stringify(Object.fromEntries(extra), null, 2)}
      </pre>
      {msgs.length > 0 && (
        <ul className="small result-error">
          {msgs.map((m, i) => (
            <li key={i}>{m}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** An editable list of text values (completion criteria, allowed sites). */
function TextList({ label, path, itemLabel, optionalList, addLabel, placeholder }: { label: string; path: FormPath; itemLabel: string; optionalList?: boolean; addLabel: string; placeholder?: string }) {
  const { def, update, announce } = useForm();
  const raw = getAt(def, path);
  const list = Array.isArray(raw) ? raw : [];
  const setList = (next: Json[]) => update((d) => (optionalList ? setOptionalList(d, path, next) : setAt(d, path, next)));
  return (
    <fieldset className="wf-fieldset">
      <legend className="field-label">{label}</legend>
      <Problems path={path} />
      {!Array.isArray(raw) && raw !== undefined && <OtherValue value={raw} />}
      {list.map((_, i) => (
        <div key={i} className="row wf-list-row">
          <div className="grow">
            <TextField label={`${itemLabel} ${i + 1}`} path={[...path, i]} {...(placeholder && { placeholder })} />
          </div>
          <Button size="sm" variant="ghost" aria-label={`Remove ${itemLabel.toLowerCase()} ${i + 1}`} onClick={() => (setList(list.filter((_, j) => j !== i)), announce(`Removed ${itemLabel.toLowerCase()} ${i + 1}.`))}>
            Remove
          </Button>
        </div>
      ))}
      <div>
        <Button size="sm" onClick={() => (setList([...list, '']), announce(`Added ${itemLabel.toLowerCase()} ${list.length + 1}.`))}>
          {addLabel}
        </Button>
      </div>
    </fieldset>
  );
}

const OtherValue = ({ value }: { value: unknown }) => <pre className="mono small wf-readonly">{JSON.stringify(value, null, 2)}</pre>;

/** Move up / Move down / Remove for an item of a list, with focus kept on the moved item. */
function ItemControls({ listPath, index, count, name, noun }: { listPath: FormPath; index: number; count: number; name: string; noun: string }) {
  const { update, announce } = useForm();
  const base = problemId([...listPath, index]);
  const move = (to: number) => {
    update((d) => moveAt(d, listPath, index, to));
    announce(`Moved ${noun} ${name} to position ${to + 1} of ${count}.`);
    // Keep focus on the item that moved (items are keyed by position).
    const which = to < index ? 'up' : 'down';
    setTimeout(() => {
      const target = problemId([...listPath, to]);
      const el = (document.getElementById(`${target}-${which}`) as HTMLButtonElement | null) ?? null;
      (el && !el.disabled ? el : (document.getElementById(`${target}-${which === 'up' ? 'down' : 'up'}`) as HTMLButtonElement | null))?.focus();
    }, 0);
  };
  return (
    <div className="row wf-item-controls">
      <Button size="sm" variant="ghost" id={`${base}-up`} aria-label={`Move ${noun} ${name} up`} disabled={index === 0} onClick={() => move(index - 1)}>
        ↑
      </Button>
      <Button size="sm" variant="ghost" id={`${base}-down`} aria-label={`Move ${noun} ${name} down`} disabled={index >= count - 1} onClick={() => move(index + 1)}>
        ↓
      </Button>
      <Button
        size="sm"
        variant="ghost"
        aria-label={`Remove ${noun} ${name}`}
        onClick={() => {
          update((d) => setAt(d, [...listPath, index], undefined));
          announce(`Removed ${noun} ${name}.`);
        }}
      >
        Remove
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function Parameters() {
  const { def, update, announce } = useForm();
  const raw = getAt(def, ['parameters']);
  const list = Array.isArray(raw) ? raw : [];
  return (
    <fieldset className="wf-fieldset" data-testid="wf-form-parameters">
      <legend className="field-label">Parameters</legend>
      <Problems path={['parameters']} />
      {list.map((p, i) => {
        const path = ['parameters', i] as const;
        const name = isObject(p) && typeof p.name === 'string' && p.name ? p.name : `#${i + 1}`;
        const type = isObject(p) ? p.type : undefined;
        return (
          <fieldset key={i} className="wf-fieldset wf-item">
            <legend>
              Parameter {i + 1}: {name}
            </legend>
            <Problems path={path} />
            <ItemControls listPath={['parameters']} index={i} count={list.length} name={name} noun="parameter" />
            <TextField label="Name" path={[...path, 'name']} hint="Used as {{name}} in steps." />
            <ChoiceField label="Type" path={[...path, 'type']} options={PARAMETER_TYPES} />
            <CheckField label="Required" path={[...path, 'required']} />
            <TextField label="Description" path={[...path, 'description']} optional />
            {type === 'boolean' ? (
              <OptionalBoolField label="Default" path={[...path, 'default']} />
            ) : (
              <DefaultField path={[...path, 'default']} type={type} />
            )}
            <OtherFields path={path} known={PARAMETER_FIELDS} />
          </fieldset>
        );
      })}
      <div>
        <Button
          size="sm"
          onClick={() => {
            update((d) => setAt(d, ['parameters'], [...list, newParameter(d)]));
            announce(`Added parameter ${list.length + 1}.`);
          }}
        >
          Add parameter
        </Button>
      </div>
    </fieldset>
  );
}

function DefaultField({ path, type }: { path: FormPath; type: unknown }) {
  const { def, update } = useForm();
  const inv = useControl(path, 'Leave empty for no default.');
  return (
    <Labelled label="Default" path={path} id={inv.id} hint="Leave empty for no default.">
      <input className="input" {...(type === 'number' && { inputMode: 'numeric' as const })} value={shown(getAt(def, path))} onChange={(e) => update((d) => setAt(d, path, defaultInput(type, e.target.value)))} {...inv} />
    </Labelled>
  );
}

function Profiles() {
  const { def, update, announce } = useForm();
  const raw = getAt(def, ['domainProfiles']);
  const list = Array.isArray(raw) ? raw : [];
  return (
    <fieldset className="wf-fieldset">
      <legend className="field-label">Permission profiles</legend>
      <span className="field-hint">Tighten what the workflow may do on a site. Profiles never loosen your settings.</span>
      <Problems path={['domainProfiles']} />
      {list.map((_, i) => {
        const path = ['domainProfiles', i] as const;
        return (
          <div key={i} className="wf-item">
            <Problems path={path} />
            <div className="row wf-list-row">
              <div className="grow">
                <TextField label={`Profile ${i + 1} site`} path={[...path, 'domain']} placeholder="example.com" />
              </div>
              <div className="grow">
                <ChoiceField label={`Profile ${i + 1} mode`} path={[...path, 'mode']} options={PROFILE_MODES.map((m) => [m, PROFILE_LABEL[m]] as const)} />
              </div>
              <Button size="sm" variant="ghost" aria-label={`Remove profile ${i + 1}`} onClick={() => (update((d) => setOptionalList(d, ['domainProfiles'], list.filter((_, j) => j !== i))), announce(`Removed profile ${i + 1}.`))}>
                Remove
              </Button>
            </div>
            <OtherFields path={path} known={PROFILE_FIELDS} />
          </div>
        );
      })}
      <div>
        <Button size="sm" onClick={() => (update((d) => setAt(d, ['domainProfiles'], [...list, { domain: '', mode: 'read_only' }])), announce(`Added profile ${list.length + 1}.`))}>
          Add profile
        </Button>
      </div>
    </fieldset>
  );
}

function Budget() {
  const { update } = useForm();
  const labels = { maxActions: 'Max actions', maxPages: 'Max page loads', maxMinutes: 'Max minutes running' } as const;
  return (
    <fieldset className="wf-fieldset" data-testid="wf-form-budget">
      <legend className="field-label">Budget</legend>
      <span className="field-hint">Leave all empty for no budget (the global limits still apply). A run stops before the step that would pass a limit.</span>
      <Problems path={['budget']} />
      <div className="row wf-list-row">
        {BUDGET_FIELDS.map((f) => (
          <div key={f} className="grow">
            <NumberField label={labels[f]} path={['budget', f]} onText={(t) => update((d) => setBudgetField(d, f, t))} />
          </div>
        ))}
      </div>
      <OtherFields path={['budget']} known={BUDGET_FIELDS} />
    </fieldset>
  );
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

function TargetEditor({ path, optional }: { path: FormPath; optional: boolean }) {
  const { def, update } = useForm();
  const t = getAt(def, path);
  const labels = { role: 'Role', name: 'Accessible name', text: 'Visible text', label: 'Label', placeholder: 'Placeholder', selector: 'CSS selector' } as const;
  if (t === undefined && optional) {
    return (
      <div className="field">
        <div>
          <Button size="sm" onClick={() => update((d) => setAt(d, path, {}))}>
            Describe an element
          </Button>
        </div>
        <Problems path={path} />
      </div>
    );
  }
  return (
    <fieldset className="wf-fieldset">
      <legend className="field-label">Element</legend>
      <span className="field-hint">Describe it by role and name where you can; at least one field is needed.</span>
      <Problems path={path} />
      {isObject(t) ? (
        <>
          <div className="wf-grid">
            {TARGET_TEXT_FIELDS.map((f) => (
              <TextField key={f} label={labels[f]} path={[...path, f]} optional />
            ))}
            <OptionalBoolField label="Exact match" path={[...path, 'exact']} />
            <NumberField label="Index (nth)" path={[...path, 'nth']} />
          </div>
          <OtherFields path={path} known={TARGET_FIELDS} />
        </>
      ) : (
        <OtherValue value={t} />
      )}
      {optional && (
        <div>
          <Button size="sm" variant="ghost" onClick={() => update((d) => setAt(d, path, undefined))}>
            Remove element
          </Button>
        </div>
      )}
    </fieldset>
  );
}

function ConditionEditor({ path }: { path: FormPath }) {
  const { def, update } = useForm();
  const c = getAt(def, path);
  const kind = isObject(c) ? c.kind : undefined;
  return (
    <fieldset className="wf-fieldset">
      <legend className="field-label">Wait until</legend>
      <Problems path={path} />
      <ChoiceField label="Condition" path={[...path, 'kind']} options={WAIT_KINDS} onPick={(k) => update((d) => setAt(d, path, changeWaitKind(getAt(d, path), k as (typeof WAIT_KINDS)[number])))} />
      {kind === 'selector' && (
        <>
          <TextField label="CSS selector" path={[...path, 'selector']} />
          <ChoiceField label="State" path={[...path, 'state']} options={['attached', 'visible', 'detached']} optional />
        </>
      )}
      {kind === 'text' && <TextField label="Text on the page" path={[...path, 'text']} />}
      {kind === 'urlIncludes' && <TextField label="Address contains" path={[...path, 'value']} />}
      {kind === 'idle' && <NumberField label="Quiet for (ms)" path={[...path, 'quietMs']} />}
      <OtherFields path={path} known={waitFields(kind)} />
    </fieldset>
  );
}

const FIELD_LABEL: Record<string, string> = { url: 'Address', active: 'Make the tab active', viewportOnly: 'Visible part only', maxElements: 'Max elements', text: 'Text to type', clear: 'Clear the field first', pressEnter: 'Press Enter after typing', key: 'Key', direction: 'Direction', amount: 'Amount (px)', value: 'Option (value or label)', checked: 'Checked', maxLength: 'Max length', format: 'Format', quality: 'Quality (1–100)' };

function ActionField({ path, field, kind }: { path: FormPath; field: string; kind: ActionFieldKind }) {
  const p = [...path, field];
  const label = FIELD_LABEL[field] ?? field;
  switch (kind) {
    case 'url':
      return <TextField label={label} path={p} placeholder="https://example.com/ or {{page}}" />;
    case 'text':
      return <TextField label={label} path={p} />;
    case 'longText':
      return <TextField label={label} path={p} multiline hint="Use {{name}} for a parameter or loop item." />;
    case 'int':
      return <NumberField label={label} path={p} />;
    case 'bool':
      return field === 'checked' ? <CheckField label={label} path={p} /> : <OptionalBoolField label={label} path={p} />;
    case 'target':
      return <TargetEditor path={p} optional={false} />;
    case 'optionalTarget':
      return <TargetEditor path={p} optional />;
    case 'condition':
      return <ConditionEditor path={p} />;
    case 'direction':
      return <ChoiceField label={label} path={p} options={['up', 'down', 'left', 'right', 'top', 'bottom']} optional />;
    case 'format':
      return <ChoiceField label={label} path={p} options={['png', 'jpeg']} optional />;
  }
}

const RECHECK_REPEATABILITY = new Set(['openTab', 'closeTab', 'back', 'forward', 'reload', 'click', 'clickAt', 'type', 'select', 'check', 'pressKey']);

function ActionEditor({ path }: { path: FormPath }) {
  const { def, update } = useForm();
  const a = getAt(def, path);
  if (!isObject(a)) {
    return (
      <div className="field">
        <Problems path={path} />
        <OtherValue value={a} />
        <div>
          <Button size="sm" onClick={() => update((d) => setAt(d, path, { type: 'navigate', url: '' }))}>
            Start a browser action
          </Button>
        </div>
      </div>
    );
  }
  const type = typeof a.type === 'string' && Object.hasOwn(ACTION_FIELDS, a.type) ? (a.type as ActionType) : undefined;
  const fields = type ? ACTION_FIELDS[type] : [];
  return (
    <fieldset className="wf-fieldset">
      <legend className="field-label">Browser action</legend>
      <Problems path={path} />
      <ChoiceField label="Action" path={[...path, 'type']} options={ACTION_TYPES} onPick={(t) => update((d) => {
        const next = setAt(d, path, changeActionType(getAt(d, path), t as ActionType));
        return t !== type && RECHECK_REPEATABILITY.has(t) ? setAt(next, [...path.slice(0, -1), 'idempotent'], false) : next;
      })} />
      {fields.map(([f, k]) => (
        <ActionField key={f} path={path} field={f} kind={k} />
      ))}
      <NumberField label="Timeout (ms)" path={[...path, 'timeoutMs']} hint="Optional." />
      <OtherFields path={path} known={['type', 'timeoutMs', ...fields.map(([f]) => f)]} />
    </fieldset>
  );
}

function RetryEditor({ path }: { path: FormPath }) {
  const { def, update } = useForm();
  const r = getAt(def, path);
  if (r === undefined) {
    return (
      <div className="field">
        <div>
          <Button size="sm" variant="ghost" onClick={() => update((d) => setAt(d, path, { maxAttempts: 2, backoffMs: 1000, retryOn: ['TIMEOUT'] }))}>
            Add a retry rule
          </Button>
        </div>
      </div>
    );
  }
  const codes = isObject(r) && Array.isArray(r.retryOn) ? r.retryOn : [];
  const all = [...RETRYABLE_CODES, ...codes.filter((c): c is string => typeof c === 'string' && !(RETRYABLE_CODES as readonly string[]).includes(c))];
  return (
    <fieldset className="wf-fieldset">
      <legend className="field-label">Retry rule</legend>
      <span className="field-hint">Only idempotent steps may be tried more than once.</span>
      <Problems path={path} />
      {isObject(r) ? (
        <>
          <div className="row wf-list-row">
            <div className="grow">
              <NumberField label="Max attempts" path={[...path, 'maxAttempts']} />
            </div>
            <div className="grow">
              <NumberField label="Wait between (ms)" path={[...path, 'backoffMs']} />
            </div>
          </div>
          <fieldset className="wf-fieldset">
            <legend className="field-label">Retry on</legend>
            <Problems path={[...path, 'retryOn']} />
            <div className="row wrap">
              {all.map((code) => (
                <label key={code} className="wf-check small">
                  <input
                    type="checkbox"
                    checked={codes.includes(code)}
                    onChange={(e) => update((d) => setAt(d, [...path, 'retryOn'], e.target.checked ? [...codes, code] : codes.filter((c) => c !== code)))}
                  />
                  <span className="mono">{code}</span>
                </label>
              ))}
            </div>
            {codes.map((_, i) => (
              <Problems key={i} path={[...path, 'retryOn', i]} />
            ))}
          </fieldset>
          <OtherFields path={path} known={RETRY_FIELDS} />
        </>
      ) : (
        <OtherValue value={r} />
      )}
      <div>
        <Button size="sm" variant="ghost" onClick={() => update((d) => setAt(d, path, undefined))}>
          Remove retry rule
        </Button>
      </div>
    </fieldset>
  );
}

const CHECK_KINDS = ['title', 'url', 'element'] as const;

function StepChecksEditor({ path, post }: { path: FormPath; post: boolean }) {
  const { def, update } = useForm();
  const value = getAt(def, path);
  const checks = Array.isArray(value) ? value : [];
  const title = post ? 'After the action' : 'Before the action';
  return (
    <fieldset className="wf-fieldset">
      <legend className="field-label">{title}</legend>
      <span className="field-hint">{post ? 'Read the page to confirm the expected result.' : 'Require this evidence before the action runs.'}</span>
      <Problems path={path} />
      {value !== undefined && !Array.isArray(value) && <OtherValue value={value} />}
      {checks.map((check, index) => {
        const item = [...path, index];
        const kind = isObject(check) && check.kind;
        return (
          <fieldset className="wf-fieldset" key={index}>
            <legend className="field-label">Check {index + 1}</legend>
            <Problems path={item} />
            <ChoiceField label="Evidence" path={[...item, 'kind']} options={CHECK_KINDS} onPick={(next) => update((d) => {
              if (next === kind) return d;
              return setAt(d, item, next === 'element' ? { kind: next, target: {} } : next === 'url' ? { kind: next, equals: '' } : { kind: next, contains: '' });
            })} />
            {kind === 'title' && <TextField label="Title contains" path={[...item, 'contains']} />}
            {kind === 'url' && <>
              <TextField label="Destination" path={[...item, 'equals']} optional />
              <TextField label="Host" path={[...item, 'host']} optional />
            </>}
            {kind === 'element' && <>
              <TargetEditor path={[...item, 'target']} optional={false} />
              <NumberField label="Match count" path={[...item, 'count']} />
              {post && <NumberField label="New matches" path={[...item, 'added']} />}
              <OptionalBoolField label="Absent" path={[...item, 'absent']} />
              <TextField label="Value" path={[...item, 'value']} optional />
              <OptionalBoolField label="Checked" path={[...item, 'checked']} />
              <OptionalBoolField label="Expanded" path={[...item, 'expanded']} />
              <OptionalBoolField label="Disabled" path={[...item, 'disabled']} />
            </>}
            {kind && <OtherFields path={item} known={
              kind === 'title' ? ['kind', 'contains'] : kind === 'url' ? ['kind', 'equals', 'host'] :
              ['kind', 'target', 'count', ...(post ? ['added'] : []), 'absent', 'value', 'checked', 'expanded', 'disabled']
            } />}
            <Button size="sm" onClick={() => update((d) => setOptionalList(d, path, checks.filter((_, n) => n !== index)))}>Remove check {index + 1}</Button>
          </fieldset>
        );
      })}
      <Button size="sm" onClick={() => update((d) => setAt(d, path, [...checks, { kind: 'title', contains: '' }]))}>{post ? 'Add expected result' : 'Add prerequisite'}</Button>
    </fieldset>
  );
}

function StepBody({ path, step }: { path: FormPath; step: Record<string, Json> }) {
  const { def, update, announce } = useForm();
  switch (step.type) {
    case 'action':
      return (
        <>
          <ActionEditor path={[...path, 'action']} />
          <CheckField label="Safe to repeat (idempotent)" path={[...path, 'idempotent']} hint="Repeating it has no extra effect, e.g. opening or reading a page. Leave unchecked for clicks that change something." />
          <OptionalBoolField label="Checkpoint" path={[...path, 'checkpoint']} />
          <RetryEditor path={[...path, 'retry']} />
          <StepChecksEditor path={[...path, 'require']} post={false} />
          <StepChecksEditor path={[...path, 'expect']} post />
        </>
      );
    case 'agent':
      return (
        <>
          <TextField label="Instruction for the agent" path={[...path, 'instruction']} multiline hint="The agent works in the run's tab, on the allowed sites only. Uses the model." />
          <OptionalBoolField label="Checkpoint" path={[...path, 'checkpoint']} />
          <RetryEditor path={[...path, 'retry']} />
        </>
      );
    case 'if':
      return (
        <>
          <TextField label="Condition" path={[...path, 'condition']} hint="A yes/no question the agent answers by reading the page (uses the model)." />
          <StepList path={[...path, 'then']} label="Then" />
          {step.else === undefined ? (
            <div>
              <Button size="sm" variant="ghost" onClick={() => (update((d) => setAt(d, [...path, 'else'], [])), announce('Added an else branch.'))}>
                Add else branch
              </Button>
            </div>
          ) : (
            <>
              <StepList path={[...path, 'else']} label="Else" />
              <div>
                <Button size="sm" variant="ghost" onClick={() => (update((d) => setAt(d, [...path, 'else'], undefined)), announce('Removed the else branch.'))}>
                  Remove else branch
                </Button>
              </div>
            </>
          )}
        </>
      );
    case 'forEach': {
      const params = getAt(def, ['parameters']);
      const names = Array.isArray(params) ? params.flatMap((p) => (isObject(p) && typeof p.name === 'string' && p.name ? [p.name] : [])) : [];
      return (
        <>
          <ChoiceField label="For each line of parameter" path={[...path, 'items']} options={names} />
          <TextField label="Call each item" path={[...path, 'as']} hint="Use it as {{name}} inside the loop." />
          <StepList path={[...path, 'body']} label="Loop body" />
        </>
      );
    }
    case 'pauseForUser':
      return <TextField label="Message for the person" path={[...path, 'message']} multiline hint="The run waits until the person presses Continue." />;
    default:
      return null;
  }
}

function StepCard({ listPath, index, count }: { listPath: FormPath; index: number; count: number }) {
  const { def } = useForm();
  const path = [...listPath, index];
  const step = getAt(def, path);
  const obj = isObject(step) ? step : undefined;
  const id = obj && typeof obj.id === 'string' && obj.id ? obj.id : `#${index + 1}`;
  const kind = obj && typeof obj.type === 'string' && (STEP_KINDS as readonly string[]).includes(obj.type) ? (obj.type as StepKind) : undefined;
  const titleId = useId();
  return (
    <li className="wf-step" data-testid="wf-step" data-path={pathText(path)}>
      <fieldset className="wf-fieldset wf-item" aria-labelledby={titleId}>
        <div className="row between wf-step-head">
          <span id={titleId} className="field-label">
            Step {index + 1}: {id} · {kind ? STEP_KIND_LABEL[kind] : 'unknown kind'}
          </span>
          <ItemControls listPath={listPath} index={index} count={count} name={id} noun="step" />
        </div>
        <Problems path={path} />
        {obj ? (
          <>
            <TextField label="Step id" path={[...path, 'id']} hint="Unique in the workflow; letters, digits, - and _." />
            <Problems path={[...path, 'type']} />
            <StepBody path={path} step={obj} />
            <OtherFields path={path} known={kind ? STEP_FIELDS[kind] : ['id']} />
          </>
        ) : (
          <OtherValue value={step} />
        )}
      </fieldset>
    </li>
  );
}

function StepList({ path, label }: { path: FormPath; label: string }) {
  const { def, update, announce } = useForm();
  const [kind, setKind] = useState<StepKind>('action');
  const raw = getAt(def, path);
  const list = Array.isArray(raw) ? raw : [];
  return (
    <fieldset className="wf-fieldset wf-steps" data-testid="wf-step-list" data-path={pathText(path)}>
      <legend className="field-label">{label}</legend>
      <Problems path={path} />
      {!Array.isArray(raw) && raw !== undefined && <OtherValue value={raw} />}
      {list.length === 0 && <div className="muted small">No steps yet.</div>}
      <ol className="wf-step-list">
        {list.map((_, i) => (
          <StepCard key={i} listPath={path} index={i} count={list.length} />
        ))}
      </ol>
      <div className="row">
        <Select aria-label={`Kind of step to add to ${label}`} value={kind} onChange={(e) => setKind(e.target.value as StepKind)}>
          {STEP_KINDS.map((k) => (
            <option key={k} value={k}>
              {STEP_KIND_LABEL[k]}
            </option>
          ))}
        </Select>
        <Button
          size="sm"
          aria-label={`Add step to ${label}`}
          onClick={() => {
            const s = newStep(kind, def);
            update((d) => setAt(d, path, [...(Array.isArray(getAt(d, path)) ? (getAt(d, path) as Json[]) : []), s]));
            announce(`Added step ${String(s.id)} to ${label}.`);
          }}
        >
          Add step
        </Button>
      </div>
    </fieldset>
  );
}

// ---------------------------------------------------------------------------
// The form
// ---------------------------------------------------------------------------

export function WorkflowForm({ def, problems, onChange, announce }: { def: Json; problems: readonly Problem[]; onChange: (fn: (def: Json) => Json) => void; announce: (message: string) => void }) {
  const ctx: FormContext = { def, problems, update: onChange, announce };
  return (
    <Ctx.Provider value={ctx}>
      <div className="stack wf-form" data-testid="wf-form">
        <fieldset className="wf-fieldset">
          <legend className="field-label">About</legend>
          <div className="wf-grid">
            <TextField label="Workflow id" path={['id']} hint="Letters, digits, - and _; fixed once published." />
            <NumberField label="Version" path={['version']} hint="Raise it to publish a change." />
          </div>
          <TextField label="Name" path={['name']} />
          <TextField label="Description" path={['description']} multiline />
          <div className="muted small">Definition format {formatVersion(def)}.</div>
          <Problems path={['schemaVersion']} />
        </fieldset>
        <Parameters />
        <fieldset className="wf-fieldset">
          <legend className="field-label">Sites and limits</legend>
          <TextList label="Allowed sites" path={['allowedDomains']} itemLabel="Site" optionalList addLabel="Add site" placeholder="example.com or *.example.com" />
          <span className="field-hint">With no sites listed, the workflow may use any site your settings allow.</span>
          <Budget />
          <Profiles />
        </fieldset>
        <StepList path={['steps']} label="Steps" />
        <TextList label="Done when" path={['completionCriteria']} itemLabel="Criterion" addLabel="Add criterion" />
        <OtherFields path={[]} known={DEFINITION_FIELDS} />
      </div>
    </Ctx.Provider>
  );
}
