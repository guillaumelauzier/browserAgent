import { useEffect, useState, type FormEvent } from 'react';
import type { BusinessResponseMap } from '../../../shared/types/businessMessages';
import { headersOf, MANAGED, MANUAL_HEADERS, VIEWS, type View } from '../../../business/sheets/views';
import type { DirectoryPreview } from '../../../business/sheets/directory';
import { request } from '../../api/client';
import { Button, Card, Field, Input, Select, TextArea } from '../primitives';
import { humanize } from './RegistryReview';

const terms = (input: FormDataEntryValue | null) => String(input ?? '').split(/[,\n]+/).map((term) => term.trim()).filter(Boolean);

export function DirectoryCard({ ventureId, evidenceRevision }: { ventureId: string; evidenceRevision: number }) {
  const [data, setData] = useState<BusinessResponseMap['businessMarket']>();
  const [view, setView] = useState<View>('competitors');
  const [url, setUrl] = useState('');
  const [preview, setPreview] = useState<DirectoryPreview>();
  const [confirmed, setConfirmed] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [giveUp, setGiveUp] = useState(false);
  const reset = () => { setGiveUp(false); setPreview(undefined); setConfirmed(undefined); };
  const update = () => setRefresh((x) => x + 1);
  const target = data?.targets[view];

  useEffect(() => {
    let live = true;
    void request({ type: 'businessMarket', ventureId }).then((result) => { if (live) setData(result); }, () => { if (live) setError('The venture market map could not be read.'); });
    return () => { live = false; };
  }, [ventureId, evidenceRevision, refresh]);

  async function run(action: () => Promise<void>) {
    setBusy(true); setError(''); setMessage('');
    try { await action(); } catch (e) { setError(e instanceof Error ? e.message : 'The directory action could not be completed.'); }
    finally { setBusy(false); }
  }
  function brief(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = new FormData(event.currentTarget);
    void run(async () => {
      await request({ type: 'businessBrief', ventureId, input: { products: terms(input.get('products')), markets: terms(input.get('markets')), industries: terms(input.get('industries')), partnerCapabilities: terms(input.get('partners')), businessModels: terms(input.get('models')) } });
      reset(); update();
    });
  }

  return <>
    <Card title="Market map" className="business-directory">
      {data && <form onSubmit={brief}>
        <p>Use comma-separated terms as they appear in company evidence.</p>
        <Field label="Venture products"><Input name="products" defaultValue={data.brief.products.join(', ')} maxLength={800} /></Field>
        <Field label="Target markets (two-letter codes)"><Input name="markets" defaultValue={data.brief.markets.join(', ')} maxLength={40} /></Field>
        <Field label="Relevant industries"><Input name="industries" defaultValue={data.brief.industries.join(', ')} maxLength={800} /></Field>
        <Field label="Relevant business models" hint="Examples include subscription, marketplace and licensing."><Input name="models" defaultValue={data.brief.businessModels?.join(', ') ?? ''} maxLength={800} /></Field>
        <Field label="Partner capabilities sought"><Input name="partners" defaultValue={data.brief.partnerCapabilities.join(', ')} maxLength={800} /></Field>
        <Button type="submit" disabled={busy}>Build market map</Button>
      </form>}
      {data?.companies.map((company) => <details key={company.companyId}>
        <summary>{company.name} · {company.proposals.length} classifications</summary>
        {company.identity.status === 'needs_review' && <p>Review company identity · {company.identity.reasons.map(humanize).join(', ')}</p>}
        {company.proposals.length === 0 && <p>Current company evidence does not support a classification for this brief.</p>}
        {company.proposals.map((p) => <section key={p.digest}>
          <h3>{humanize(p.kind)}</h3><p>{p.reason} {p.confidence} evidence confidence · {p.state}</p>
          <p>Venture fit {p.fit.score}/100 · {p.fit.criteria.map(({ dimension, matched, requested }) => `${dimension} ${matched}/${requested}`).join(' · ')}</p>
          <details><summary>Evidence for this classification</summary><ul>{company.evidence.filter((o) => p.observationIds.includes(o.id)).map((o) => <li key={o.id} style={{ overflowWrap: 'anywhere' }}>{typeof o.value === 'string' ? o.value : JSON.stringify(o.value)} · {humanize(o.sourceType)} · {new Date(o.observedAt).toLocaleDateString()} {o.url && <>· <a href={o.url} target="_blank" rel="noreferrer">{o.url}</a></>}</li>)}</ul></details>
          {(['confirmed', 'rejected'] as const).map((verdict) => <Button key={verdict} disabled={busy || p.state === verdict} onClick={() => void run(async () => {
            await request({ type: 'businessMarketDecision', ventureId, companyId: company.companyId, digest: p.digest, verdict }); reset(); update();
          })}>{verdict === 'confirmed' ? 'Confirm classification' : 'Reject classification'}</Button>)}
        </section>)}
        {company.changes.length > 0 && <details><summary>Evidence changes in the last 30 days</summary><ul>{company.changes.map((c) => <li key={c.field} style={{ overflowWrap: 'anywhere' }}>{c.field} · {JSON.stringify(c.before.values)} → {JSON.stringify(c.after.values)} · {humanize(c.after.status)}</li>)}</ul></details>}
        {company.refresh.length > 0 && <p>Sources to refresh · {company.refresh.map(({ field }) => field).join(', ')}</p>}
      </details>)}
      {data && VIEWS.map((choice) => {
        const entries = data.companies.flatMap((company) => company.proposals.filter((p) => p.view === choice && p.state !== 'rejected').map((p) => ({ company, p })));
        entries.sort((a, b) => Number(b.p.state === 'confirmed') - Number(a.p.state === 'confirmed') || b.p.fit.score - a.p.fit.score || Number(b.p.confidence === 'medium') - Number(a.p.confidence === 'medium') || a.company.name.localeCompare(b.company.name));
        return <details key={choice}><summary>{choice === 'partners' ? 'Partner shortlist' : 'Competitor comparison'} · {entries.length}</summary>
          <ul>{entries.map(({ company, p }) => <li key={p.digest}>{company.name} · {humanize(p.kind)} · {p.state} · fit {p.fit.score}/100<br />{p.reason}</li>)}</ul>
        </details>;
      })}
    </Card>
    <Card title="Company directory export">
      <Field label="Directory view"><Select aria-label="Directory view" value={view} disabled={busy} onChange={(e) => { setView(e.target.value as View); reset(); setError(''); setMessage(''); }}>
        {VIEWS.map((choice) => <option key={choice} value={choice}>{choice}</option>)}
      </Select></Field>
      <details><summary>Set up a dedicated worksheet</summary><p>Connect Google in Settings. Create a separate worksheet for this view and paste this header row in cell A1. Only owner-confirmed classifications are exported.</p><Field label="Worksheet header row"><TextArea readOnly value={[...MANAGED.map((column) => headersOf(view)[column]), ...MANUAL_HEADERS].join('\t')} /></Field></details>
      {!target && <>
        <Field label="Directory worksheet link"><Input type="url" value={url} onChange={(e) => setUrl(e.target.value)} /></Field>
        <Button disabled={busy || !url.trim()} onClick={() => void run(async () => { await request({ type: 'businessConnectDirectory', ventureId, view, url }); setUrl(''); reset(); update(); })}>Link worksheet</Button>
      </>}
      {target && <>
        <p>Linked worksheet · {target.sheetId}</p>
        {target.pending ? <><Button disabled={busy} onClick={() => void run(async () => {
          const result = await request({ type: 'businessReconcileDirectory', ventureId, view });
          setMessage(result?.ok ? describe(result.results) : result ? humanize(result.error) : 'There is no pending write.'); update();
        })}>Reconcile by readback</Button>
          <details><summary>The worksheet can no longer be read</summary>
            <p>Use this when the worksheet or the Google account is gone. The worksheet is read once more. If that fails, it is unlinked and the result of the last write stays unknown. Nothing is written.</p>
            <label className="check-inline"><input type="checkbox" checked={giveUp} onChange={(e) => setGiveUp(e.target.checked)} /> The result of this write may stay unknown.</label>
            <Button variant="danger" disabled={busy || !giveUp} onClick={() => void run(async () => {
              const { results } = await request({ type: 'businessGiveUpDirectory', ventureId, view, accepted: giveUp });
              setMessage(results ? describe(results) : 'Worksheet unlinked. The result of its last write is unknown.'); reset(); update();
            })}>Give up and unlink</Button>
          </details></> : <>
          <Button disabled={busy} onClick={() => void run(async () => { reset(); setPreview(await request({ type: 'businessPreviewDirectory', ventureId, view })); })}>Preview worksheet changes</Button>
          <Button variant="ghost" disabled={busy} onClick={() => void run(async () => { await request({ type: 'businessDisconnectDirectory', ventureId, view }); reset(); update(); })}>Unlink worksheet</Button>
        </>}
      </>}
      {data?.givenUp.filter((w) => w.view === view).map((w) => <p key={w.at}>Result unknown · {w.rows} {w.rows === 1 ? 'row' : 'rows'} sent to worksheet {w.sheetId}, given up {new Date(w.at).toLocaleDateString()}. Check that worksheet yourself if you can.</p>)}
      {preview && <section data-testid="directory-preview">
        <h3>Proposed changes · {preview.destination.worksheet}</h3>
        <p style={{ overflowWrap: 'anywhere' }}>{preview.destination.spreadsheetUrl}</p>
        <p>{preview.unchanged} unchanged · {preview.changes.length} proposed rows · {preview.held.length} held cells or rows · {preview.unplaced.length} unplaced companies</p>
        {preview.changes.map((change) => <details key={change.id}><summary>{change.kind} · {change.key}</summary><ul>{change.changes.map((cell) => <li key={cell.column}>{headersOf(view)[cell.column]} · {cell.before || '(empty)'} → {cell.after}</li>)}</ul></details>)}
        {preview.held.length > 0 && <details><summary>Held cells and rows</summary><ul>{preview.held.map((held, i) => <li key={`${held.key}-${i}`}>{held.key} · {humanize(held.kind)}{'column' in held && ` · ${headersOf(view)[held.column]}`}</li>)}</ul></details>}
        {preview.unplaced.length > 0 && <details><summary>Companies to review</summary><ul>{preview.unplaced.map(({ recordId, reason }) => <li key={recordId}>{data?.companies.find(({ companyId }) => companyId === recordId)?.name ?? 'Company'} · {humanize(reason)}</li>)}</ul></details>}
        {preview.changes.length > 0 && <>
          <label className="check-inline"><input type="checkbox" checked={confirmed === preview.hash} onChange={(e) => setConfirmed(e.target.checked ? preview.hash : undefined)} /> Send these exact changes to this worksheet.</label>
          <Button disabled={busy || confirmed !== preview.hash} onClick={() => void run(async () => {
            const result = await request({ type: 'businessApplyDirectory', ventureId, view, hash: preview.hash });
            setMessage(result.ok ? describe(result.results) : humanize(result.error));
            reset(); update();
          })}>Write and verify directory</Button>
        </>}
      </section>}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
    </Card>
  </>;
}

function describe(results: Record<string, string>): string {
  return [...new Set(Object.values(results))].map((state) => `${Object.values(results).filter((value) => value === state).length} ${humanize(state)}`).join(' · ') || 'No worksheet changes.';
}
