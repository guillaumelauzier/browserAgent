import type { ElementTarget } from '../../shared/types/actions';
import { Field, Input } from './primitives';

const ROLES = ['', 'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'option', 'heading'];

/** Editor for semantic element targets. */
export function TargetEditor({ value, onChange }: { value: ElementTarget; onChange: (t: ElementTarget) => void }) {
  const set = <K extends keyof ElementTarget>(k: K, v: ElementTarget[K] | '') => {
    const next = { ...value };
    if (v === '' || v === undefined) delete next[k];
    else next[k] = v as ElementTarget[K];
    onChange(next);
  };
  return (
    <div className="grid-2">
      <Field label="Role">
        <select className="input select" value={value.role ?? ''} onChange={(e) => set('role', e.target.value)} aria-label="Role">
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {r || 'any'}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Accessible name">
        <Input value={value.name ?? ''} onChange={(e) => set('name', e.target.value)} placeholder="e.g. Contact us" aria-label="Accessible name" />
      </Field>
      <Field label="Text">
        <Input value={value.text ?? ''} onChange={(e) => set('text', e.target.value)} placeholder="visible text" aria-label="Text" />
      </Field>
      <Field label="Label / placeholder">
        <Input value={value.label ?? value.placeholder ?? ''} onChange={(e) => set('label', e.target.value)} placeholder="form label" aria-label="Label" />
      </Field>
      <Field label="CSS selector">
        <Input value={value.selector ?? ''} onChange={(e) => set('selector', e.target.value)} placeholder="#id, .class" aria-label="CSS selector" />
      </Field>
      <Field label="Ref / nth">
        <div className="row">
          <Input value={value.ref ?? ''} onChange={(e) => set('ref', e.target.value)} placeholder="e12" aria-label="Ref" />
          <Input
            type="number"
            min={0}
            value={value.nth ?? ''}
            onChange={(e) => set('nth', e.target.value === '' ? '' : Number(e.target.value))}
            placeholder="nth"
            aria-label="nth"
            style={{ width: 64 }}
          />
        </div>
      </Field>
      <label className="check-inline">
        <input type="checkbox" checked={!!value.exact} onChange={(e) => set('exact', e.target.checked || '')} /> Exact match
      </label>
    </div>
  );
}
