import { useEffect, useState, type FormEvent } from 'react';
import type { BusinessResponseMap } from '../../shared/types/businessMessages';
import type { ExtractRequest } from '../../business/workbench';
import { request } from '../api/client';
import { Button, Card, Empty, Field, Input, Select } from '../components/primitives';
import { DirectoryCard } from '../components/business/DirectoryCard';
import { humanize, registryDate, RegistryImport, ReviewDecision } from '../components/business/RegistryReview';

type VentureList = BusinessResponseMap['businessVentures'];
type Venture = BusinessResponseMap['businessVenture'];

export function BusinessPage() {
  const [ventures, setVentures] = useState<VentureList>([]);
  const [ventureId, setVentureId] = useState('');
  const [venture, setVenture] = useState<Venture>();
  const [companyId, setCompanyId] = useState('');
  const [detail, setDetail] = useState<BusinessResponseMap['businessCompany']>();
  const [tab, setTab] = useState<{ id: number; url: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [revision, setRevision] = useState(0);
  const update = () => setRevision((value) => value + 1);

  useEffect(() => {
    let live = true;
    void request({ type: 'businessVentures' }).then((list) => { if (live) setVentures(list); }, () => { if (live) setError('The local ventures could not be read.'); });
    return () => { live = false; };
  }, [revision]);

  useEffect(() => {
    let live = true;
    if (ventureId) void request({ type: 'businessVenture', ventureId }).then((value) => { if (live) setVenture(value); }, () => { if (live) setError('The venture could not be read.'); });
    return () => { live = false; };
  }, [ventureId, revision]);

  useEffect(() => {
    let live = true;
    if (ventureId && companyId) void request({ type: 'businessCompany', ventureId, companyId }).then((value) => { if (live) setDetail(value); }, () => { if (live) setError('The company could not be read.'); });
    return () => { live = false; };
  }, [ventureId, companyId, revision]);

  async function run(action: () => Promise<void>) {
    setBusy(true); setError(''); setStatus('');
    try { await action(); } catch (e) { setError(e instanceof Error ? e.message : 'The business operation could not be completed.'); }
    finally { setBusy(false); }
  }

  function selectVenture(id: string) { setVenture(undefined); setVentureId(id); selectCompany(''); }
  function selectCompany(id: string) { setDetail(undefined); setTab(undefined); setCompanyId(id); }
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = String(new FormData(form).get('name') ?? '');
    void run(async () => { selectVenture(await request({ type: 'businessCreateVenture', name })); form.reset(); update(); });
  }
  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const input = new FormData(form);
    const text = (name: string) => String(input.get(name) ?? '');
    void run(async () => {
      selectCompany(await request({ type: 'businessAddCompany', ventureId, input: { name: text('name'), address: text('address'), country: text('country'), approved: input.has('approved') } }));
      form.reset(); update();
    });
  }
  function capture(refresh: boolean) {
    if (!tab) return;
    void run(async () => {
      const result = await request({ type: 'businessCapture', ventureId, companyId, input: { tabId: tab.id, url: tab.url, refresh } });
      setStatus(result.reused ? 'Using the recent observation. Refresh to read the page again.' : `${result.added} observations recorded from the company website.`);
      setTab(undefined); update();
    });
  }
  const hasIndividualReview = detail?.company.record.individualChecks.some((check) => check.status === 'not_started' && !check.provider);
  const importRegistry = (input: ExtractRequest) => run(async () => {
    const result = await request({ type: 'businessRegistry', ventureId, companyId, input });
    setStatus(`Compared ${result.rows} registry rows. Skipped ${result.skipped} unusable rows.`); update();
  });
  function removeCompany() {
    if (window.confirm('Delete this company and its local evidence and review history?')) void run(async () => {
      await request({ type: 'businessRemove', ventureId, companyId }); selectCompany(''); update();
    });
  }

  return <div className="page-stack" data-testid="business-workbench">
    <Card title="Business research">
      <Field label="Venture"><Select aria-label="Venture" value={ventureId} disabled={busy} onChange={(e) => selectVenture(e.target.value)}><option value="">Choose a venture</option>{ventures.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</Select></Field>
      <form onSubmit={create}>
        <Field label="New venture name"><Input name="name" maxLength={120} required /></Field>
        <Button type="submit" disabled={busy}>Create venture</Button>
      </form>
    </Card>
    {error && <p role="alert">{error}</p>}
    {status && <p role="status">{status}</p>}
    {venture && <Card title="Companies" actions={<Button variant="ghost" size="sm" disabled={busy} onClick={() => {
      if (window.confirm('Delete this venture and all of its local business evidence?')) void run(async () => { await request({ type: 'businessRemove', ventureId }); selectVenture(''); update(); });
    }}>Delete venture</Button>}>
      <Field label="Company record"><Select aria-label="Company record" value={companyId} disabled={busy} onChange={(e) => selectCompany(e.target.value)}><option value="">Choose a company</option>{venture.companies.map(({ profile }) => <option key={profile.id} value={profile.id}>{profile.name} · {profile.domains[0]}</option>)}</Select></Field>
      <form onSubmit={add}>
        <Field label="Company name"><Input name="name" maxLength={120} required /></Field>
        <Field label="Approved company homepage"><Input name="address" type="url" required /></Field>
        <Field label="Company country code" hint="Optional, for example FR or CA."><Input aria-label="Company country code" name="country" maxLength={2} /></Field>
        <label className="check-inline"><input type="checkbox" name="approved" required /> I checked this company website and may use its public pages.</label>
        <Button type="submit" disabled={busy}>Add company</Button>
      </form>
    </Card>}
    {venture && <DirectoryCard key={venture.id} ventureId={venture.id} evidenceRevision={revision} />}
    {!venture && <Empty title="Choose a venture">Each venture has its own companies, evidence and reviews.</Empty>}
    {detail && <>
      <Card title={detail.company.profile.name} actions={<Button variant="ghost" size="sm" disabled={busy} onClick={removeCompany}>Delete company</Button>}>
        <p>Open the public homepage, legal, about, contact, products or pricing page in a browser tab and select it here.</p>
        <Button disabled={busy} onClick={() => void run(async () => {
          const selected = await request({ type: 'getActiveTab' });
          if (!selected?.url) throw new Error('Open the company website first.');
          setTab({ id: selected.id, url: selected.url });
        })}>Use open company page</Button>
        {tab && <div><p style={{ overflowWrap: 'anywhere' }}>{tab.url}</p><Button disabled={busy} onClick={() => capture(false)}>Read this public page</Button>{detail.company.pages.length > 0 && <Button disabled={busy} onClick={() => capture(true)}>Refresh this page now</Button>}</div>}
        <p>Website identity · {humanize(detail.company.identity.status)}</p>
        {detail.company.identity.reasons.length > 0 && <p>{detail.company.identity.reasons.map(humanize).join(', ')}</p>}
        {detail.related.map(({ name, match }) => <p key={name}>Review possible duplicate · {name} · {humanize(match.verdict)}</p>)}
        {detail.company.suggestedPages.length > 0 && <details><summary>Other public pages to check</summary><ul>{detail.company.suggestedPages.map((p) => <li key={p.url}><a href={p.url} target="_blank" rel="noreferrer">{humanize(p.kind)}</a></li>)}</ul></details>}
      </Card>
      <Card title="Company evidence">
        {detail.fields.filter((f) => f.values.length || f.status !== 'not_researched').map((field) => <details key={field.field}>
          <summary>{field.field.replace(/([a-z])([A-Z])/g, '$1 $2')} · {humanize(field.status)}</summary>
          {field.reasons.length > 0 && <p>{field.reasons.map(humanize).join(', ')}</p>}
          {detail.company.record.fields[field.field]?.map((o) => <p key={o.id} style={{ overflowWrap: 'anywhere' }}>{typeof o.value === 'string' ? o.value : JSON.stringify(o.value)}<br /><span className="muted">{humanize(o.sourceType)} · {humanize(o.method)} · {o.confidence} confidence · {o.sourceType === 'registry' ? registryDate(o.observedAt) : new Date(o.observedAt).toLocaleDateString()} {o.locator && `· ${o.locator}`} {o.supersededAt && `· Replaced ${new Date(o.supersededAt).toLocaleDateString()}`} {o.url && <>· <a href={o.url} target="_blank" rel="noreferrer">{o.url}</a></>}</span></p>)}
        </details>)}
      </Card>
      <RegistryImport key={companyId} busy={busy} onImport={importRegistry} />
      <Card title="Human review queue">
        <p>KYB review · {humanize(detail.kyb.state)}. Individual verification requires an approved provider and a human reviewer. Keep personal documents and case details out of this workspace.</p>
        {hasIndividualReview && <p>Open item · Individual verification needs an authorized human reviewer.</p>}
        <Button size="sm" disabled={busy} onClick={() => void run(async () => {
          await request({ type: 'businessIndividualReview', ventureId, companyId, requested: !hasIndividualReview }); update();
        })}>{hasIndividualReview ? 'Remove individual review reminder' : 'Add individual review reminder'}</Button>
        {detail.queue.open.length === 0 && <p className="muted">No open evidence items.</p>}
        {detail.queue.open.map((item) => <ReviewDecision key={item.id} item={item} company={detail.company} busy={busy} onDecide={(input) => void run(async () => { await request({ type: 'businessDecide', ventureId, companyId, input }); update(); })} />)}
        {detail.queue.settled.length > 0 && <details><summary>Prior decisions</summary>{detail.queue.settled.flatMap((item) => item.history.map((d) => <p key={d.id}>{humanize(d.verdict)} · {new Date(d.decidedAt).toLocaleDateString()} · {d.note}</p>))}</details>}
        {detail.company.ledger.checks.length > 0 && <details><summary>Registry history</summary>{detail.company.ledger.checks.map((c) => <p key={c.id}>{c.authority} · {c.jurisdiction} · {humanize(c.outcome)} · {c.sourceVersion} · {c.asOf ? `As of ${registryDate(c.asOf)}` : 'No source date'} · Checked {new Date(c.retrievedAt).toLocaleDateString()}{c.publisherUrl && <><br /><span style={{ overflowWrap: 'anywhere' }}>{c.publisherUrl}</span></>}</p>)}</details>}
      </Card>
    </>}
  </div>;
}
