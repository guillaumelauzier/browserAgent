import { useState } from 'react';
import type { ActionResult, PageSnapshot } from '../../shared/types/results';
import { Badge } from './primitives';
import { errorHint, resultTone, verificationLabel } from './format';

function isScreenshot(v: unknown): v is { dataUrl: string } {
  return !!v && typeof v === 'object' && typeof (v as { dataUrl?: unknown }).dataUrl === 'string';
}

function isSnapshot(v: unknown): v is PageSnapshot {
  return !!v && typeof v === 'object' && Array.isArray((v as { elements?: unknown }).elements);
}

function isText(v: unknown): v is { text: string; truncated: boolean } {
  return !!v && typeof v === 'object' && typeof (v as { text?: unknown }).text === 'string';
}

/** Renders an ActionResult honestly: execution and verification are shown separately. */
export function ResultView({ result }: { result: ActionResult }) {
  const [raw, setRaw] = useState(false);
  const { success, verification, error, target, durationMs } = result;
  return (
    <div className={`result result-${resultTone(result)}`} data-testid="action-result">
      <div className="result-head">
        <Badge tone={resultTone(result)}>{success ? verificationLabel(verification.status) : error?.code ?? 'Failed'}</Badge>
        <span className="muted">{durationMs} ms</span>
        <button type="button" className="link-btn" onClick={() => setRaw((r) => !r)}>
          {raw ? 'Hide JSON' : 'JSON'}
        </button>
      </div>
      {target && (
        <div className="result-target">
          <span className="role-pill">{target.role}</span> {target.name || target.text || `<${target.tag}>`} <code className="ref">{target.ref}</code>
        </div>
      )}
      {error && (
        <div className="result-error">
          {error.message}
          {errorHint(error.code) && <div className="muted">{errorHint(error.code)}</div>}
        </div>
      )}
      {success && verification.evidence.length > 0 && (
        <ul className="evidence">
          {verification.evidence.map((e, i) => (
            <li key={i}>{e}</li>
          ))}
        </ul>
      )}
      {success && isScreenshot(result.result) && <img className="shot" src={result.result.dataUrl} alt="Captured viewport" />}
      {success && isText(result.result) && (
        <pre className="text-out">
          {result.result.text || '(empty)'}
          {result.result.truncated ? '\n… (truncated)' : ''}
        </pre>
      )}
      {success && isSnapshot(result.result) && (
        <div className="muted">
          {result.result.elements.length} interactive elements{result.result.truncated ? ` (+${result.result.truncated} more)` : ''}. Open the Inspector to browse them.
        </div>
      )}
      {raw && <pre className="json">{JSON.stringify(result, (k, v) => (k === 'dataUrl' ? '[image]' : v), 2)}</pre>}
    </div>
  );
}
