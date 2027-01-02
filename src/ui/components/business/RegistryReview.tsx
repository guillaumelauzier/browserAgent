import { useState, type FormEvent } from 'react';
import type { CompanyFile, ExtractRequest } from '../../../business/workbench';
import type { DecisionInput, ReviewItem, Verdict } from '../../../business/registry/queue';
import { EXTRACT_LIMITS } from '../../../business/registry/extract';
import { registrationKey } from '../../../business/compare';
import { Button, Card, Field, Input, Select, TextArea } from '../primitives';

export function RegistryImport({ onImport, busy }: { onImport: (input: ExtractRequest) => Promise<void>; busy: boolean }) {
  const [file, setFile] = useState<File>();
  const [official, setOfficial] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const str = (name: string) => String(form.get(name) ?? '').trim();
    if (!file || file.size > EXTRACT_LIMITS.bytes) return setError('Choose a registry CSV of up to 20 MB.');
    setError('');
    try {
      await onImport({ authority: str('authority'), jurisdiction: str('jurisdiction'), publisherUrl: str('publisher'), version: str('version'), date: str('date'), columns: { number: str('number'), legalName: str('legalName'), ...Object.fromEntries(['status', 'statusSince', 'formerName', 'country'].flatMap((key) => str(key) ? [[key, str(key)]] : [])) }, text: await file.text(), official });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The registry extract could not be read.');
    }
  }
  return <Card title="Official registry extract">
    <form onSubmit={(event) => void submit(event)}>
      <Field label="Registry publisher address"><Input name="publisher" type="url" required /></Field>
      <Field label="Registry identifier" hint="Use the same identifier as the registration evidence, if it lists one."><Input name="authority" placeholder="fr-sirene" required maxLength={60} /></Field>
      <Field label="Registry jurisdiction"><Input name="jurisdiction" placeholder="FR" required maxLength={9} /></Field>
      <Field label="Registry edition"><Input name="version" required maxLength={60} /></Field>
      <Field label="Extract date"><Input name="date" type="date" required /></Field>
      <Field label="Registry CSV"><Input type="file" accept=".csv,text/csv" required onChange={(e) => { setFile(e.target.files?.[0]); setOfficial(false); }} /></Field>
      <details>
        <summary>CSV column mapping</summary>
        <Field label="Registration number column"><Input name="number" defaultValue="number" required /></Field>
        <Field label="Legal name column"><Input name="legalName" defaultValue="legalName" required /></Field>
        <Field label="Registration status column" hint="Recognizes active, suspended, in liquidation and dissolved. Other values stay unknown."><Input name="status" /></Field>
        <Field label="Status date column"><Input name="statusSince" /></Field>
        <Field label="Former legal name column"><Input name="formerName" /></Field>
        <Field label="Country column"><Input name="country" /></Field>
      </details>
      <label className="check-inline"><input type="checkbox" checked={official} onChange={(e) => setOfficial(e.target.checked)} /> I obtained this edition from the official publisher and may use it for this venture.</label>
      <Button type="submit" disabled={busy || !official || !file}>Compare registry extract</Button>
      {error && <p role="alert">{error}</p>}
    </form>
  </Card>;
}

const VERDICTS: Record<ReviewItem['kind'], Verdict[]> = {
  possible_match: ['same_entity', 'different_entity', 'needs_evidence'],
  conflict: ['accept_value', 'needs_evidence'],
  registration_not_active: ['noted', 'needs_evidence'],
  expired: ['needs_evidence'], missing_identifier: ['needs_evidence'], no_register_entry: ['needs_evidence'], source_unavailable: ['needs_evidence'],
};

export const humanize = (value: string) => value.replace(/_/g, ' ');
/** Registry edition dates are UTC calendar dates, regardless of the reviewer's time zone. */
export const registryDate = (epoch: number) => new Date(epoch).toISOString().slice(0, 10);

export function ReviewDecision({ item, company, busy, onDecide }: { item: ReviewItem; company: CompanyFile; busy: boolean; onDecide(input: Omit<DecisionInput, 'reviewerRole'>): void }) {
  const [verdict, setVerdict] = useState<Verdict>('needs_evidence');
  const [acceptedId, setAcceptedId] = useState('');
  const [note, setNote] = useState('');
  const evidence = Object.values(company.record.fields).flat().filter((o) => item.evidenceIds.includes(o.id));
  const candidates = company.ledger.candidates.filter((c) => item.evidenceIds.includes(c.id));
  return <details>
    <summary>{humanize(item.kind)}{item.field && ` · ${item.field}`}</summary>
    <ul className="plain-list">
      {candidates.map(({ id, entry, signals, checkId }) => {
        const check = company.ledger.checks.find((x) => x.id === checkId);
        return <li key={id}>{entry.legalName} · {registrationKey(entry.registration)} · {entry.locator} · {check?.sourceVersion} · {check?.asOf && registryDate(check.asOf)}<br />{signals.map(humanize).join(', ')}</li>;
      })}
      {evidence.map((o) => <li key={o.id}>{typeof o.value === 'string' ? o.value : JSON.stringify(o.value)} · {humanize(o.sourceType)} · {o.sourceType === 'registry' ? registryDate(o.observedAt) : new Date(o.observedAt).toLocaleDateString()}</li>)}
    </ul>
    {item.history.map((d) => <p key={d.id} className="muted">{humanize(d.verdict)} · {d.reviewerRole} · {new Date(d.decidedAt).toLocaleString()} · {d.note}</p>)}
    <Field label="Review decision"><Select value={verdict} onChange={(e) => setVerdict(e.target.value as Verdict)}>{VERDICTS[item.kind].map((v) => <option key={v} value={v}>{humanize(v)}</option>)}</Select></Field>
    {verdict === 'accept_value' && <Field label="Evidence to accept"><Select value={acceptedId} onChange={(e) => setAcceptedId(e.target.value)}><option value="">Choose evidence</option>{evidence.map((o) => <option key={o.id} value={o.id}>{typeof o.value === 'string' ? o.value : JSON.stringify(o.value)} · {humanize(o.sourceType)}</option>)}</Select></Field>}
    <Field label="Review note"><TextArea value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></Field>
    <Button disabled={busy || !note.trim() || (verdict === 'accept_value' && !acceptedId)} onClick={() => onDecide({ itemId: item.id, verdict, note: note.trim(), evidenceIds: verdict === 'accept_value' ? [acceptedId] : item.evidenceIds, ...(verdict === 'accept_value' && { acceptedId }) })}>Record decision</Button>
  </details>;
}
