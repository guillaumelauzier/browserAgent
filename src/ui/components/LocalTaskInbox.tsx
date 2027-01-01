import { useState } from 'react';
import { CAPABILITY, INBOX_CHANNEL, MAX_PACKET, type InboxCommand, type InboxResult, type Target } from '../../mcp/inbox';
import type { Envelope } from '../../shared/types/messages';
import { Button, Card, Field, Input, TextArea } from './primitives';

export function LocalTaskInbox() {
  const [open, setOpen] = useState(false);
  const [clientId, setClient] = useState('');
  const [target, setTarget] = useState<Target>();
  const [packet, setPacket] = useState('');
  const [result, setResult] = useState<InboxResult>();
  const [transfer, setTransfer] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function send(command: InboxCommand) {
    setError('');
    setTransfer('');
    setBusy(true);
    try {
      const response = await chrome.runtime.sendMessage({ channel: INBOX_CHANNEL, command }) as Envelope<InboxResult> | undefined;
      if (!response?.ok) throw new Error(response?.error.message ?? 'The inbox did not respond. Refresh and check its status.');
      setResult(response.data);
      setTarget(response.data.target);
      if (response.data.pairing || response.data.reply) setTransfer(JSON.stringify(response.data.pairing ?? response.data.reply, null, 2));
      if (command.operation === 'import') setPacket('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Refresh the inbox and try again.');
    } finally { setBusy(false); }
  }

  return <Card title="Private task inbox">
    <p className="small muted">Pair a conversation with one open page in an active test project. The only task is checking whether that page has a title.</p>
    {!open ? <Button onClick={() => { setOpen(true); void send({ operation: 'overview' }); }}>Open inbox</Button> : <>
      <Field label="Conversation UUID">
        <Input aria-label="Conversation UUID" maxLength={36} value={clientId} onChange={(e) => setClient(e.target.value)} />
      </Field>
      <div className="row">
        <Button disabled={busy} onClick={() => void send({ operation: 'preview' })}>Preview active page</Button>
        <Button disabled={busy} onClick={() => void send({ operation: 'overview' })}>Refresh inbox</Button>
      </div>
      {target && <div>
        <p className="small">Pairing will permit review of title checks on this exact page for 15 minutes. Keep the pairing packet inside the intended conversation.</p>
        <p className="small"><code>{target.address}</code></p>
        <Button disabled={busy || clientId.length !== 36} onClick={() => void send({ operation: 'pair', clientId, target })}>Pair this page</Button>
      </div>}
      {!!result?.grants.length && <>
        <Field label="Task packet">
          <TextArea aria-label="Task packet" rows={4} maxLength={MAX_PACKET} value={packet} onChange={(e) => setPacket(e.target.value)} />
        </Field>
        <Button disabled={busy || !packet.trim()} onClick={() => void send({ operation: 'import', text: packet })}>Import task packet</Button>
      </>}
      {result?.grants.map((grant) => <section key={grant.id} className="stack">
        <p className="small"><code>{grant.target.address}</code></p>
        <div className="muted small">Conversation {grant.clientId} · Expires {new Date(grant.expiresAt).toLocaleTimeString()}</div>
        {grant.tasks.map((task) => <div key={task.id}>
          <div className="small">Check page title · {task.stage} · {task.id}</div>
          {task.stage === 'pending' && <Button disabled={busy} onClick={() => void send({ operation: 'approve', grantId: grant.id, requestId: task.id })}>Approve title check</Button>}
          {task.stage === 'uncertain' && <p className="small">The evidence could not be verified. Check the page and submit a new request if needed.</p>}
          {task.stage === 'verified' && <Button disabled={busy} onClick={() => void send({ operation: 'release', grantId: grant.id, requestId: task.id })}>
            {task.releasedAt === undefined ? 'Release title result for copying' : 'Show released result'}
          </Button>}
          {(task.stage === 'pending' || task.stage === 'running') && <Button disabled={busy} onClick={() => void send({
            operation: 'import',
            text: JSON.stringify({ version: 1, operation: 'cancel_task', grantId: grant.id, clientId: grant.clientId, requestId: task.id }),
          })}>Cancel title check</Button>}
        </div>)}
        <Button disabled={busy} onClick={() => void send({ operation: 'revoke', grantId: grant.id })}>Revoke pairing</Button>
      </section>)}
      {transfer && <Field label={result?.pairing ? 'Pairing packet' : 'Task response'}>
        <TextArea aria-label={result?.pairing ? 'Pairing packet' : 'Task response'} rows={5} readOnly value={transfer} />
      </Field>}
      {error && <p className="small" role="alert">{error}</p>}
      <p className="small muted">Packet capability <code>{CAPABILITY}</code>. Copy only the packet or response you intend to share.</p>
    </>}
  </Card>;
}
