import { useMemo, useState } from 'react';
import type { PageSnapshot, ResolvedElement } from '../../shared/types/results';
import { useBackground } from '../hooks/useBackground';
import { Badge, Button, Card, Empty, Input } from '../components/primitives';
import { ResultView } from '../components/ResultView';
import type { ActionResult } from '../../shared/types/results';

/** Browse the interactive elements of the active page and act on them by ref. */
export function InspectorPage() {
  const { run, running, setPage, setDraftTarget } = useBackground();
  const [snap, setSnap] = useState<PageSnapshot | null>(null);
  const [filter, setFilter] = useState('');
  const [last, setLast] = useState<ActionResult | null>(null);

  const inspect = async () => {
    const r = await run({ type: 'snapshot' });
    setLast(r.success ? null : r);
    if (r.success) setSnap(r.result as PageSnapshot);
  };

  const shown = useMemo(() => {
    if (!snap) return [];
    const f = filter.trim().toLowerCase();
    if (!f) return snap.elements;
    return snap.elements.filter((e) => `${e.role} ${e.name} ${e.text ?? ''} ${e.placeholder ?? ''} ${e.ref}`.toLowerCase().includes(f));
  }, [snap, filter]);

  const click = async (el: ResolvedElement) => setLast(await run({ type: 'click', target: { ref: el.ref } }));
  const use = (el: ResolvedElement) => {
    setDraftTarget({ ref: el.ref });
    setPage('control');
  };

  return (
    <div className="page">
      <Card
        title="Page elements"
        actions={
          <Button variant="primary" size="sm" onClick={() => void inspect()} disabled={running > 0} data-testid="inspect">
            {snap ? 'Refresh' : 'Inspect page'}
          </Button>
        }
      >
        {snap ? (
          <>
            <div className="muted small">
              {snap.title} — {snap.elements.length} elements{snap.truncated ? ` (+${snap.truncated} not shown)` : ''}
              {snap.frames.length > 0 && ` · ${snap.frames.filter((f) => f.access === 'read').length} of ${snap.frames.length} frame(s) read`}
            </div>
            <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter by role, name or ref" aria-label="Filter elements" />
          </>
        ) : (
          <Empty title="No snapshot yet">Inspect the active tab to list its buttons, links and fields with stable refs.</Empty>
        )}
      </Card>

      {last && <ResultView result={last} />}

      {snap && (
        <ul className="element-list" data-testid="element-list">
          {shown.map((el) => (
            <li key={el.ref} className={`element ${el.inViewport ? '' : 'offscreen'}`}>
              <div className="element-main">
                <span className="role-pill">{el.role}</span>
                <span className="element-name">{el.name || el.text || el.placeholder || `<${el.tag}>`}</span>
                {el.disabled && <Badge>disabled</Badge>}
                {el.sensitiveField && <Badge tone="danger">{el.sensitiveField}</Badge>}
                {el.checked !== undefined && <Badge tone={el.checked ? 'success' : 'neutral'}>{el.checked ? 'checked' : 'unchecked'}</Badge>}
              </div>
              <div className="element-meta">
                <code className="ref">{el.ref}</code>
                {el.href && <span className="muted truncate">{el.href}</span>}
                {el.value && !el.sensitiveField && <span className="muted truncate">= {el.value}</span>}
              </div>
              <div className="element-actions">
                <Button size="sm" variant="ghost" onClick={() => void click(el)} disabled={running > 0 || el.disabled}>
                  Click
                </Button>
                <Button size="sm" variant="ghost" onClick={() => use(el)}>
                  Use as target
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
