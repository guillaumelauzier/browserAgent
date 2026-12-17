import { useEffect, useState } from 'react';
import type { BrowserAction, ElementTarget, ScrollDirection } from '../../shared/types/actions';
import type { ActionResult } from '../../shared/types/results';
import { useBackground } from '../hooks/useBackground';
import { Button, Card, Field, Input, Select } from '../components/primitives';
import { ResultView } from '../components/ResultView';
import { TargetEditor } from '../components/TargetEditor';

type Kind = 'click' | 'type' | 'pressKey' | 'scroll' | 'select' | 'check' | 'extractText' | 'waitFor' | 'snapshot' | 'screenshot';

const KINDS: { id: Kind; label: string; needsTarget: boolean | 'optional' }[] = [
  { id: 'click', label: 'Click', needsTarget: true },
  { id: 'type', label: 'Type', needsTarget: true },
  { id: 'pressKey', label: 'Press key', needsTarget: 'optional' },
  { id: 'scroll', label: 'Scroll', needsTarget: 'optional' },
  { id: 'select', label: 'Select option', needsTarget: true },
  { id: 'check', label: 'Check / uncheck', needsTarget: true },
  { id: 'extractText', label: 'Read text', needsTarget: 'optional' },
  { id: 'waitFor', label: 'Wait for text', needsTarget: false },
  { id: 'snapshot', label: 'Inspect page', needsTarget: false },
  { id: 'screenshot', label: 'Screenshot', needsTarget: false },
];

function hasTarget(t: ElementTarget): boolean {
  return Object.keys(t).some((k) => k !== 'exact');
}

export function ControlPage() {
  const { run, running, draftTarget, setDraftTarget } = useBackground();
  const [url, setUrl] = useState('');
  const [kind, setKind] = useState<Kind>('click');
  const [target, setTarget] = useState<ElementTarget>({});
  const [text, setText] = useState('');
  const [clear, setClear] = useState(true);
  const [pressEnter, setPressEnter] = useState(false);
  const [key, setKey] = useState('Enter');
  const [direction, setDirection] = useState<ScrollDirection>('down');
  const [checked, setChecked] = useState(true);
  const [result, setResult] = useState<ActionResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Element picked in the Inspector.
  useEffect(() => {
    if (draftTarget) {
      setTarget(draftTarget);
      setDraftTarget(null);
    }
  }, [draftTarget, setDraftTarget]);

  const exec = async (action: BrowserAction) => {
    setError(null);
    try {
      setResult(await run(action));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const meta = KINDS.find((k) => k.id === kind)!;
  const t = hasTarget(target) ? target : undefined;

  const build = (): BrowserAction | null => {
    switch (kind) {
      case 'click':
        return t ? { type: 'click', target: t } : null;
      case 'type':
        return t ? { type: 'type', target: t, text, clear, pressEnter } : null;
      case 'pressKey':
        return { type: 'pressKey', key, ...(t && { target: t }) };
      case 'scroll':
        return t ? { type: 'scroll', target: t } : { type: 'scroll', direction };
      case 'select':
        return t ? { type: 'select', target: t, value: text } : null;
      case 'check':
        return t ? { type: 'check', target: t, checked } : null;
      case 'extractText':
        return { type: 'extractText', ...(t && { target: t }) };
      case 'waitFor':
        return { type: 'waitFor', condition: { kind: 'text', text } };
      case 'snapshot':
        return { type: 'snapshot' };
      case 'screenshot':
        return { type: 'screenshot' };
    }
  };
  const action = build();

  return (
    <div className="page">
      <Card title="Navigate">
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            if (url.trim()) void exec({ type: 'navigate', url });
          }}
        >
          <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="example.com" aria-label="URL" />
          <Button variant="primary" type="submit" disabled={!url.trim()}>
            Go
          </Button>
        </form>
        <div className="row wrap">
          <Button size="sm" onClick={() => void exec({ type: 'back' })}>Back</Button>
          <Button size="sm" onClick={() => void exec({ type: 'forward' })}>Forward</Button>
          <Button size="sm" onClick={() => void exec({ type: 'reload' })}>Reload</Button>
          <Button size="sm" disabled={!url.trim()} onClick={() => void exec({ type: 'openTab', url })}>Open in new tab</Button>
        </div>
      </Card>

      <Card title="Action">
        <Field label="Action">
          <Select value={kind} onChange={(e) => setKind(e.target.value as Kind)} aria-label="Action type">
            {KINDS.map((k) => (
              <option key={k.id} value={k.id}>
                {k.label}
              </option>
            ))}
          </Select>
        </Field>

        {meta.needsTarget !== false && (
          <details className="target-box" open>
            <summary>
              Target {meta.needsTarget === 'optional' && <span className="muted">(optional)</span>}
            </summary>
            <TargetEditor value={target} onChange={setTarget} />
          </details>
        )}

        {(kind === 'type' || kind === 'select' || kind === 'waitFor') && (
          <Field label={kind === 'type' ? 'Text to type' : kind === 'select' ? 'Option value or label' : 'Text to wait for'}>
            <Input value={text} onChange={(e) => setText(e.target.value)} aria-label="Action text" />
          </Field>
        )}
        {kind === 'type' && (
          <div className="row wrap">
            <label className="check-inline">
              <input type="checkbox" checked={clear} onChange={(e) => setClear(e.target.checked)} /> Replace existing text
            </label>
            <label className="check-inline">
              <input type="checkbox" checked={pressEnter} onChange={(e) => setPressEnter(e.target.checked)} /> Press Enter after
            </label>
          </div>
        )}
        {kind === 'pressKey' && (
          <Field label="Key" hint="Enter, Tab, Escape, ArrowDown, or a single character">
            <Input value={key} onChange={(e) => setKey(e.target.value)} aria-label="Key" />
          </Field>
        )}
        {kind === 'scroll' && !t && (
          <Field label="Direction">
            <Select value={direction} onChange={(e) => setDirection(e.target.value as ScrollDirection)} aria-label="Scroll direction">
              {(['down', 'up', 'top', 'bottom', 'left', 'right'] as const).map((d) => (
                <option key={d}>{d}</option>
              ))}
            </Select>
          </Field>
        )}
        {kind === 'check' && (
          <label className="check-inline">
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} /> Desired state: checked
          </label>
        )}

        <div className="row end">
          <Button variant="primary" disabled={!action || running > 0} onClick={() => action && void exec(action)} data-testid="run-action">
            {running ? 'Running…' : 'Run'}
          </Button>
        </div>
        {!action && <div className="muted">Specify a target to run this action.</div>}
      </Card>

      {error && <div className="banner banner-danger">{error}</div>}
      {result && <ResultView result={result} />}
    </div>
  );
}
