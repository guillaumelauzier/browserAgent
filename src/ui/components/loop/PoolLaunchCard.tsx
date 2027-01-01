import { useEffect, useState } from 'react';
import { sameConversation, PLATFORM_ORIGINS } from '../../../research/loop/identity';
import { poolBriefing, poolLaunchProblem, proposalProblem } from '../../../research/loop/poolLaunch';
import type { RegistryProject } from '../../../research/orchestration/registry';
import { request } from '../../api/client';
import { useBackground } from '../../hooks/useBackground';
import { Button, Card, Field, Input, Select } from '../primitives';
import { errText } from '../research/labels';

/** Explicit owner launch from the coordinator tab or a pasted legacy proposal.
 * Neither visiting a page nor pasting JSON grants permission to send. */
export function PoolLaunchCard({ proposal, loopId, onlyActive = false }: { proposal?: unknown; loopId?: string; onlyActive?: boolean }) {
  const { loops = [], activeTab, refreshLoops, setPage, loopRev } = useBackground();
  const [pools, setPools] = useState<RegistryProject[] | null>(null);
  const [mode, setMode] = useState<'prepare' | 'adopt'>('prepare');
  const [waves, setWaves] = useState('1');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const candidates = loops.filter((p) => p.orchestration && (loopId ? p.id === loopId : onlyActive ? sameConversation(activeTab?.tab?.url, p.config.coordinatorUrl) : true));
  const interested = candidates.length > 0 || proposal !== undefined;
  useEffect(() => {
    if (!interested) return;
    let current = true;
    request({ type: 'orchList' }).then((list) => { if (current) setPools(list); }).catch((e) => { if (current) setError(errText(e)); });
    return () => { current = false; };
  }, [interested, loopRev]);
  const matches = candidates.flatMap((p) => {
    const rp = pools?.find((r) => r.id === p.orchestration?.registryProjectId);
    return rp && !proposalProblem(proposal, p, rp) ? [{ p, rp }] : [];
  });
  const match = matches.length === 1 ? matches[0] : undefined;
  const problem = !match ? (pools === null ? 'Checking saved researcher pools…' : 'No unique matching saved pool. Set up or review the linked project and its conversation links in Loop.') :
    poolLaunchProblem(match.p, match.rp) ?? (match.p.exactPoolLaunch || match.p.currentRoundId || !['draft', 'paused', 'awaiting_user'].includes(match.p.status) || !['configured', 'initializing', 'confirming_config'].includes(match.p.phase) ? 'This project has started. Use the Loop dashboard to monitor or resume it.' : undefined);
  if (onlyActive && !interested && !notice) return null;
  if (loopId && !interested && !notice) return null;
  if (proposal === undefined && !notice && match && (match.p.exactPoolLaunch || match.p.currentRoundId || match.p.status === 'running')) return null;
  const launch = async () => {
    if (!match || problem || busy || !/^[1-9]\d*$/.test(waves) || Number(waves) > 100) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      // Permission request must occur in the actual owner click.
      const providers = new Set(match.rp.researchers.filter((r) => r.enabled).map((r) => r.provider));
      const origins = [...PLATFORM_ORIGINS.chatgpt, ...[...providers].flatMap((provider) => PLATFORM_ORIGINS[provider])];
      if (import.meta.env.MODE !== 'e2e' && (!await chrome.permissions.request({ origins }) || !await chrome.permissions.contains({ origins }))) {
        setError('Chrome did not grant the required AI site access. Nothing was sent.');
        return;
      }
      const { p, rp } = match;
      const started = await request({ type: 'loopLaunchPool', id: p.id, input: { expectedUpdatedAt: p.updatedAt, registryRevision: rp.revision, mode, waves: Number(waves), ...(proposal !== undefined && { proposal }) } });
      setNotice(started.status === 'running' ? 'Launch accepted. Checking the enabled conversations and Drive before dispatch.' : `Launch returned ${started.status}. ${started.blockedReason ?? ''}`);
      refreshLoops();
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  };

  return <Card title="Launch researcher pool">
    <div className="stack" data-testid="pool-launch">
      {proposal !== undefined && <div className="small">Research configuration detected. It is not a workflow definition. The saved pool, Drive folder and register are authoritative; pasted links and instructions cannot replace them.</div>}
      {match && <div className="small"><strong>{match.rp.name}</strong> · {match.rp.researchers.filter((r) => r.enabled).length} enabled researchers</div>}
      {problem && <div className="small muted">{problem}</div>}
      {match && !problem && <>
        <div className="small">ChatGPT writes the prompts. Browser Agent copies them to the saved conversations and checks Drive and the register before the next wave. No AI API key is needed.</div>
        <Field label="First wave"><Select value={mode} disabled={busy} onChange={(e) => setMode(e.target.value === 'adopt' ? 'adopt' : 'prepare')}>
          <option value="prepare">Ask ChatGPT for the first wave</option>
          <option value="adopt">Use ChatGPT’s latest finished wave</option>
        </Select></Field>
        <Field label="Total waves" hint="Includes the first wave. Further waves start only after delivery and register checks pass."><Input type="number" min={1} max={100} value={waves} disabled={busy} onChange={(e) => setWaves(e.target.value)} /></Field>
        {mode === 'prepare' && <details><summary className="small">Review the one-time message to ChatGPT</summary><pre className="small" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{poolBriefing(match.rp)}</pre></details>}
        <Button variant="primary" disabled={busy || !/^[1-9]\d*$/.test(waves) || Number(waves) > 100} onClick={() => void launch()}>{busy ? 'Launching…' : mode === 'prepare' ? 'Approve and launch' : 'Approve latest prompts and launch'}</Button>
      </>}
      {notice && <div role="status" className="small">{notice}</div>}
      {error && <div role="alert" className="small result-error">{error}</div>}
      {!loopId && <Button size="sm" onClick={() => setPage('loop')}>Open Loop dashboard</Button>}
    </div>
  </Card>;
}
