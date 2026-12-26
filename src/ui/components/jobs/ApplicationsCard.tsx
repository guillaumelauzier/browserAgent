import { useState } from 'react';
import { reconcile } from '../../../jobsearch/application/submission';
import { AgentError } from '../../../shared/types/results';
import { request } from '../../api/client';
import { Card } from '../primitives';
import { ApplicationTracker } from './ApplicationReview';
import { SheetExport } from './SheetExport';
import { applicationLedger, pageInTab, type Applications } from './applications';

const originOf = (url: string | undefined): string => {
  try {
    return new URL(url ?? '').origin;
  } catch {
    return '';
  }
};

/** The applications the owner sent or prepared (#364). Checking only reads; nothing is sent from here. */
export function ApplicationsCard({ applications }: { applications: Applications }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not work.');
    }
    await applications.reload();
    setBusy(false);
  };
  const check = (id: string) =>
    run(async () => {
      const record = applications.records.find((r) => r.id === id);
      const tab = await request({ type: 'getActiveTab' });
      // Another site is not read at all.
      if (!record || !tab || !record.origins.includes(originOf(tab.url))) throw new AgentError('INVALID_STATE', record?.origins.length ? `Open the confirmation or status page on ${record.origins.join(' or ')} first.` : 'This site stays manual. Record what you know instead.', false);
      await reconcile(id, { ledger: applicationLedger(), port: pageInTab(tab.id) });
    });
  return (
    <Card title="My applications">
      <div className="muted small">Kept on this device: job, status, dates, file names and what the site answered. Your answers are not kept. An uncertain application is never sent again by itself.</div>
      {(error || applications.error) && <div className="result-error small" role="alert">{error || applications.error}</div>}
      <ApplicationTracker
        records={applications.records}
        busy={busy}
        onCheck={(id) => void check(id)}
        onDecide={(id, decision, evidence) => void run(() => applicationLedger().ownerDecision(id, decision, evidence))}
        onRemove={(r) => confirm(`Remove “${r.title}” at ${r.employer} from the list? You are then no longer warned about applying to it twice.`) && void run(() => applicationLedger().remove(r.id))}
      />
      {applications.records.length > 0 && <SheetExport records={applications.records} />}
    </Card>
  );
}
