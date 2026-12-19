/**
 * Settings → Diagnostics (#144): which build the panel and the background
 * worker run, a read-only browser self-test on the active tab, and a
 * redacted diagnostics export to attach to a bug report.
 */
import { useEffect, useState } from 'react';
import { SELF_TEST_LABEL, type SelfTestResult } from '../../shared/types/diagnostics';
import { BUILD_INFO, buildLabel, type BuildInfo } from '../../shared/buildInfo';
import { request } from '../api/client';
import { useBackground } from '../hooks/useBackground';
import { Badge, Button, Card } from './primitives';
import { download } from './research/labels';

export const BUILD_DIFFERS = 'The side panel and the background run different builds: reload the extension and reopen the panel.';

/** The panel's build and the worker's, with a warning when they differ. */
export function BuildIdentity({ panel, worker }: { panel: BuildInfo; worker: BuildInfo | null | 'error' }) {
  const differs = worker !== null && worker !== 'error' && (worker.commit !== panel.commit || worker.dirty !== panel.dirty);
  return (
    <div className="stack small">
      <div data-testid="settings-build-id">
        <span className="muted">Build: </span>
        <code>{buildLabel(panel)}</code>
        {panel.buildDate !== 'unknown' && <span className="muted"> · {panel.buildDate.slice(0, 10)}</span>}
      </div>
      {worker === 'error' && <div className="warning-text">The background worker did not report its build.</div>}
      {differs && (
        <div className="result-error" role="alert" data-testid="build-differs">
          {BUILD_DIFFERS} (background: {buildLabel(worker)})
        </div>
      )}
    </div>
  );
}

export function SelfTestResults({ result, panel = BUILD_INFO }: { result: SelfTestResult; panel?: BuildInfo }) {
  return (
    <ol className="checks" data-testid="self-test-results">
      {result.checks.map((c) => {
        // The build check compares the worker's build with this panel's.
        const ok = c.id === 'build' ? c.ok && result.build.commit === panel.commit : c.ok;
        const detail = c.id === 'build' && result.build.commit !== panel.commit ? `${c.detail}; the panel runs ${buildLabel(panel)}` : c.detail;
        const code = c.id === 'build' && !ok ? 'BUILD_MISMATCH' : c.code;
        return (
          <li key={c.id} data-testid={`self-test-${c.id}`} data-ok={ok ? 'true' : 'false'} className="row">
            <Badge tone={ok ? 'success' : c.skipped ? 'neutral' : c.code === 'NO_HOST_PERMISSION' || c.code === 'BUILD_MISMATCH' ? 'warning' : 'danger'}>{ok ? 'ok' : c.skipped ? 'skipped' : 'fail'}</Badge>
            <span>
              <strong>{SELF_TEST_LABEL[c.id]}</strong>
              {!ok && code && !c.skipped && (
                <>
                  {' '}
                  <code>{code}</code>
                </>
              )}
              <span className="muted"> {detail}</span>
              <span className="muted"> · {c.ms} ms</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export function DiagnosticsSettings() {
  const { activeTab } = useBackground();
  const [worker, setWorker] = useState<BuildInfo | null | 'error'>(null);
  const [result, setResult] = useState<SelfTestResult | null>(null);
  const [busy, setBusy] = useState<'test' | 'export' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    request({ type: 'getBuildInfo' }).then(setWorker, () => setWorker('error'));
  }, []);

  const runTest = async () => {
    setBusy('test');
    setError(null);
    try {
      const tabId = activeTab.tab?.id;
      setResult(await request({ type: 'browserSelfTest', ...(tabId !== undefined && { tabId }) }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const exportDiagnostics = async () => {
    setBusy('export');
    setError(null);
    try {
      const f = await request({ type: 'exportDiagnostics' });
      download(f.name, f.json, 'application/json');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card title="Diagnostics">
      <div className="stack">
        <BuildIdentity panel={BUILD_INFO} worker={worker} />
        <div className="muted small">
          The self-test only reads the active tab (no clicks, typing or navigation). The export holds the build, settings switches, the model server's kind and status, and
          counts and error codes of recent tasks: no instructions, page text, titles, addresses beyond the site, or element names.
        </div>
        <div className="row">
          <Button size="sm" variant="primary" data-testid="self-test-run" disabled={busy !== null} onClick={() => void runTest()}>
            {busy === 'test' ? 'Testing…' : 'Run browser self-test'}
          </Button>
          <Button size="sm" data-testid="diagnostics-export" disabled={busy !== null} onClick={() => void exportDiagnostics()}>
            {busy === 'export' ? 'Exporting…' : 'Export diagnostics'}
          </Button>
        </div>
        {error && (
          <div className="result-error small" role="alert">
            {error}
          </div>
        )}
        {result && <SelfTestResults result={result} />}
      </div>
    </Card>
  );
}
