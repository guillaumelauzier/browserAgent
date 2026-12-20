import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SessionRole } from '../../../research/loop/SessionTabPlan';
import { groupTabsByProject, selectTabs, type InventoryTab, type TabCentreProject, type TabProvider, type TabResearchStatus, type TabSelector } from '../../../research/loop/tabInventory';
import type { LoopStatus } from '../../../research/loop/types';
import type { UiRequest, UiResponseMap } from '../../../shared/types/messages';
import { request } from '../../api/client';
import { Badge, Button, Card, Field, Input, Select, TextArea, type Tone } from '../primitives';
import { PROJECT_LABEL, PROJECT_TONE, errText } from '../research/labels';
import { ProjectTabGroups } from './ProjectTabGroups';

/** Local provider badges: text only, bundled with the extension. No remote favicon is ever fetched. */
export const PROVIDER_BADGE: Record<TabProvider, { short: string; name: string; tone: Tone }> = {
  chatgpt: { short: 'GPT', name: 'ChatGPT', tone: 'accent' },
  perplexity: { short: 'PPLX', name: 'Perplexity', tone: 'success' },
  gemini: { short: 'GEM', name: 'Gemini', tone: 'warning' },
  other: { short: 'WEB', name: 'Other site', tone: 'neutral' },
};

const STATUS_TEXT: Record<TabResearchStatus, string> = {
  idle: 'Idle',
  assigned: 'Assigned',
  writing: 'Researching',
  replied: 'Replied',
  verified: 'Delivered',
  needs_owner: 'Needs you',
  blocked: 'Blocked',
  paused: 'Paused',
};
const STATUS_TONE: Record<TabResearchStatus, Tone> = { idle: 'neutral', assigned: 'accent', writing: 'accent', replied: 'success', verified: 'success', needs_owner: 'warning', blocked: 'danger', paused: 'warning' };
const REFUSAL: Record<string, string> = { not_open: 'tab no longer open', unassigned: 'not assigned to a project session', disabled: 'session disabled' };

type View = UiResponseMap['loopTabsInventory'];

/**
 * Research tab control centre: every open browser tab with its title, domain,
 * address, provider and whether it is active; selection by tab, project,
 * provider or role; opening and importing conversation links; assigning tabs
 * to project sessions; research status, pending confirmations, assignments and
 * blocked sessions per project; per-project and per-session pause; running
 * the loop for selected projects or tabs through the existing start gate; and
 * the emergency stop. Opening, importing and assigning never send a message.
 * Everything shown stays in this browser.
 */
export function TabControlCentre({ onClose }: { onClose?: () => void }) {
  const [view, setView] = useState<View | null>(null);
  const [loads, setLoads] = useState(0);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState('');
  const [importText, setImportText] = useState('');
  const [agentTask, setAgentTask] = useState('');
  const [importPlan, setImportPlan] = useState<UiResponseMap['loopTabsImportPreview'] | null>(null);
  const [filter, setFilter] = useState<{ project: string; provider: TabProvider | ''; role: SessionRole | '' }>({ project: '', provider: '', role: '' });

  const load = useCallback(() => {
    request({ type: 'loopTabsInventory' })
      .then((v) => {
        setView(v);
        setLoads((n) => n + 1);
        // A tab that closed drops out of the selection.
        setSelected((s) => new Set([...s].filter((id) => v.inventory.tabs.some((t) => t.tabId === id))));
      })
      .catch((e: unknown) => setError(errText(e)));
  }, []);
  useEffect(load, [load]);

  const run = async (fn: () => Promise<string | void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const msg = await fn();
      if (msg) setNotice(msg);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
      load();
    }
  };

  const tabs = view?.inventory.tabs ?? [];
  const projects = useMemo(() => view?.projects ?? [], [view]);
  const projectOf = (id: string) => projects.find((p) => p.id === id);
  const groups = useMemo(() => (view ? groupTabsByProject(view.inventory, projects) : []), [view, projects]);
  const confirmAbove = view?.confirmAbove ?? 12;
  const expected = (ids: Iterable<string>) => Object.fromEntries([...ids].flatMap((id) => (projectOf(id) ? [[id, projectOf(id)!.loopStatus]] : []))) as Record<string, LoopStatus>;

  const toggle = (id: number) => setSelected((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set([...s, id])));
  const selectBy = (sel: TabSelector, add = false) => setSelected((s) => new Set([...(add ? s : []), ...selectTabs(tabs, sel)]));
  const selectedTabs = tabs.filter((t) => selected.has(t.tabId));
  const selectedProjects = [...new Set(selectedTabs.flatMap((t) => (t.mapping ? [t.mapping.projectId] : [])))];

  const reportRun = (r: UiResponseMap['loopTabsRun'], what: string) => {
    if (r.needsConfirmation) return `More than ${confirmAbove} items: confirm to continue.`;
    const ok = r.results.filter((x) => x.ok).length;
    const failed = r.results.filter((x) => !x.ok).map((x) => `${projectOf(x.projectId)?.name ?? x.projectId}: ${x.error}`);
    const refused = r.refused.map((x) => `tab ${x.tabId}: ${REFUSAL[x.reason] ?? x.reason}`);
    return [`${what}: ${ok} project(s) done.`, ...failed, ...(refused.length ? [`Refused ${refused.length} tab(s) (${refused.join('; ')}).`] : [])].join(' ');
  };

  const runOnTabs = (action: 'start' | 'pause' | 'resume') =>
    run(async () => {
      if (action === 'start' && !window.confirm(`Start research for ${selectedProjects.length} project(s)? Prompts will be sent to their configured conversations once each project's start gate passes.`)) return;
      const req: UiRequest = { type: 'loopTabsRun', action, tabIds: [...selected], expected: expected(selectedProjects) };
      let r = await request(req);
      if (r.needsConfirmation && window.confirm(`This acts on more than ${confirmAbove} items. Continue?`)) r = await request({ ...req, confirmed: true });
      return reportRun(r, action === 'start' ? 'Start' : action === 'pause' ? 'Paused selected sessions' : 'Resumed selected sessions');
    });
  const runProject = (p: TabCentreProject, action: 'start' | 'pause' | 'resume') =>
    run(async () => {
      if (action === 'start' && !window.confirm(`Start research for ${p.name}? Prompts will be sent to the configured conversations.`)) return;
      return reportRun(await request({ type: 'loopTabsRun', action, projectIds: [p.id], expected: { [p.id]: p.loopStatus } }), p.name);
    });

  const openUrl = () =>
    run(async () => {
      const r = await request({ type: 'loopTabsOpenUrl', url, active: true });
      setUrl('');
      return r.reused ? 'That conversation was already open: its tab was brought to the front.' : 'Opened in a new tab. Nothing was sent.';
    });
  const previewImport = () => run(async () => void setImportPlan(await request({ type: 'loopTabsImportPreview', text: importText })));
  const confirmImport = () =>
    run(async () => {
      if (!importPlan) return;
      const big = importPlan.newTabs > confirmAbove;
      if (big && !window.confirm(`Open ${importPlan.newTabs} new tabs?`)) return;
      const r = await request({ type: 'loopTabsImport', text: importText, confirmed: big });
      if (r.executed) {
        setImportPlan(null);
        setImportText('');
      }
      return r.executed ? `Opened ${r.opened} tab(s) in the background. Nothing was sent.${r.warning ? ` ${r.warning}` : ''}` : (r.warning ?? 'Nothing was opened.');
    });
  /**
   * A generic agent task on the selected tabs: one ordinary startTask per tab,
   * with that tab id (Session 01's entry point and tab authorization). The
   * agent's own approvals and domain policy apply to each task.
   */
  const startAgentTasks = () =>
    run(async () => {
      const ids = selectedTabs.map((t) => t.tabId);
      if (!ids.length || !agentTask.trim()) return;
      if (!window.confirm(`Start ${ids.length} agent task(s), one per selected tab? Each task runs with the agent's normal approvals.`)) return;
      let started = 0;
      for (const tabId of ids) {
        await request({ type: 'startTask', instruction: agentTask.trim(), tabId });
        started++;
      }
      setAgentTask('');
      return `Started ${started} agent task(s). Follow them on the Tasks page.`;
    });
  const closeDuplicates = () =>
    run(async () => {
      const dups = selectedTabs.filter((t) => t.duplicateOf !== undefined).map((t) => t.tabId);
      if (!dups.length) return 'No duplicate tab is selected.';
      if (!window.confirm(`Close ${dups.length} duplicate tab(s)? The tab kept for each conversation stays open.`)) return;
      const r = await request({ type: 'loopTabsCloseDuplicates', tabIds: dups, confirmed: true });
      return `Closed ${r.closed} duplicate tab(s).`;
    });
  const emergencyStop = () =>
    run(async () => {
      if (!window.confirm('Emergency stop: stop every research loop now? Nothing new is sent; work already on the providers continues there.')) return;
      const r = await request({ type: 'loopEmergencyStop' });
      const finishing = r.stopping?.length ?? 0;
      return `Emergency stop: ${r.stopped.length} loop(s) stopped${finishing ? `, ${finishing} still finishing a page action (nothing more is sent)` : ''}${r.failed.length ? `, ${r.failed.length} failed` : ''}.`;
    });

  const filteredSelect = () => {
    if (filter.project) selectBy({ kind: 'project', projectId: filter.project });
    else if (filter.provider) selectBy({ kind: 'provider', provider: filter.provider });
    else if (filter.role) selectBy({ kind: 'role', role: filter.role });
  };

  return (
    <Card
      title="Research tab control centre"
      actions={
        <>
          <Button size="sm" variant="danger" disabled={busy} data-testid="tab-centre-emergency-stop" onClick={() => void emergencyStop()}>
            Emergency stop
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={load} data-testid="tab-centre-refresh">
            Refresh
          </Button>
          {onClose && (
            <Button size="sm" variant="ghost" onClick={onClose}>
              Close
            </Button>
          )}
        </>
      }
    >
      <div className="stack small" data-testid="tab-centre">
        <div className="muted">Every open tab, matched to your research projects. Opening, importing and assigning tabs never sends a message; starting research uses each project&apos;s start gate. Links and assignments stay in this browser.</div>

        <div className="row wrap" role="group" aria-label="Open a link">
          <Field label="Open a ChatGPT, Perplexity or Gemini link">
            <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" aria-label="Link to open" data-testid="tab-centre-url" />
          </Field>
          <Button size="sm" disabled={busy || !url.trim()} onClick={() => void openUrl()} data-testid="tab-centre-open-url">
            Open
          </Button>
        </div>

        <details>
          <summary>Import several conversation links</summary>
          <div className="stack">
            <TextArea rows={4} value={importText} onChange={(e) => { setImportText(e.target.value); setImportPlan(null); }} aria-label="Conversation links, one per line" placeholder="One conversation link per line" data-testid="tab-centre-import-text" />
            <div className="row">
              <Button size="sm" disabled={busy || !importText.trim()} onClick={() => void previewImport()} data-testid="tab-centre-import-preview">
                Preview
              </Button>
            </div>
            {importPlan && (
              <div className="confirm-box" data-testid="tab-centre-import-plan">
                <div className="strong">
                  {importPlan.newTabs} new tab(s) would open{importPlan.truncated ? ' (only the first 50 links are read)' : ''}.
                </div>
                <ul>
                  {importPlan.rows.map((r) => (
                    <li key={r.line}>
                      Link {r.line}: {IMPORT_TEXT[r.status]}
                      {r.platform && ` · ${PROVIDER_BADGE[r.platform].name}`}
                      {r.session && ` · ${r.session.projectName} (${r.session.label})`}
                    </li>
                  ))}
                </ul>
                <div className="row end">
                  <Button size="sm" variant="ghost" onClick={() => setImportPlan(null)}>
                    Cancel
                  </Button>
                  <Button size="sm" variant="primary" disabled={busy || importPlan.newTabs === 0} onClick={() => void confirmImport()} data-testid="tab-centre-import-confirm">
                    Open {importPlan.newTabs} tab(s)
                  </Button>
                </div>
              </div>
            )}
          </div>
        </details>

        <div className="row wrap" role="group" aria-label="Select tabs">
          <Button size="sm" variant="ghost" onClick={() => selectBy({ kind: 'all' })} data-testid="tab-centre-select-all">
            Select all
          </Button>
          <Select aria-label="Select by project" value={filter.project} onChange={(e) => setFilter({ project: e.target.value, provider: '', role: '' })} data-testid="tab-centre-filter-project">
            <option value="">Project…</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          <Select aria-label="Select by provider" value={filter.provider} onChange={(e) => setFilter({ project: '', provider: e.target.value as TabProvider | '', role: '' })} data-testid="tab-centre-filter-provider">
            <option value="">Provider…</option>
            {(Object.keys(PROVIDER_BADGE) as TabProvider[]).map((p) => (
              <option key={p} value={p}>
                {PROVIDER_BADGE[p].name}
              </option>
            ))}
          </Select>
          <Select aria-label="Select by role" value={filter.role} onChange={(e) => setFilter({ project: '', provider: '', role: e.target.value as SessionRole | '' })} data-testid="tab-centre-filter-role">
            <option value="">Role…</option>
            <option value="coordinator">Coordinators</option>
            <option value="researcher">Researchers</option>
          </Select>
          <Button size="sm" variant="ghost" disabled={!filter.project && !filter.provider && !filter.role} onClick={filteredSelect} data-testid="tab-centre-select-filter">
            Select
          </Button>
          <Button size="sm" variant="ghost" onClick={() => selectBy({ kind: 'duplicates' })}>
            Select duplicates
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
            Clear
          </Button>
        </div>

        <div className="row wrap" role="group" aria-label="Act on selected tabs" data-testid="tab-centre-bulk">
          <span className="muted" aria-live="polite" data-testid="tab-centre-selected-count">
            {selected.size} selected
          </span>
          <Button size="sm" disabled={busy || !selectedProjects.length} onClick={() => void runOnTabs('start')} data-testid="tab-centre-run-selected">
            Start research for selected
          </Button>
          <Button size="sm" disabled={busy || !selectedProjects.length} onClick={() => void runOnTabs('pause')} data-testid="tab-centre-pause-selected">
            Pause selected sessions
          </Button>
          <Button size="sm" disabled={busy || !selectedProjects.length} onClick={() => void runOnTabs('resume')} data-testid="tab-centre-resume-selected">
            Resume selected sessions
          </Button>
          <Button size="sm" variant="ghost" disabled={busy || !selectedTabs.some((t) => t.duplicateOf !== undefined)} onClick={() => void closeDuplicates()} data-testid="tab-centre-close-duplicates">
            Close selected duplicates
          </Button>
        </div>

        <div className="row wrap" role="group" aria-label="Agent task on selected tabs">
          <Field label="Agent task for each selected tab" hint="One ordinary agent task per tab, with the agent's usual approvals. Research loops use Start above instead.">
            <Input value={agentTask} onChange={(e) => setAgentTask(e.target.value)} aria-label="Agent task for each selected tab" data-testid="tab-centre-agent-task" />
          </Field>
          <Button size="sm" disabled={busy || !selected.size || !agentTask.trim()} onClick={() => void startAgentTasks()} data-testid="tab-centre-agent-task-start">
            Start on selected tabs
          </Button>
        </div>

        {view && <ProjectTabGroups projects={projects} busy={busy} run={run} refreshKey={loads} />}

        {notice && (
          <div className="pending" role="status" data-testid="tab-centre-notice">
            {notice}
          </div>
        )}
        {error && (
          <div className="banner-danger small" role="alert">
            {error}
          </div>
        )}
        {view && view.inventory.duplicates > 0 && <div className="pending">{view.inventory.duplicates} tab(s) repeat a conversation another tab already shows.</div>}

        {groups.map((g) => {
          const p = g.projectId ? projectOf(g.projectId) : undefined;
          return (
            <section key={g.projectId ?? 'other'} className="stack" aria-label={g.projectName} data-testid={`tab-centre-group-${g.projectId ?? 'other'}`}>
              <div className="row wrap">
                <strong>{g.projectName}</strong>
                {p && <Badge tone={PROJECT_TONE[p.loopStatus]}>{PROJECT_LABEL[p.loopStatus]}</Badge>}
                {p && <span className="muted">{p.research.activeAssignments} active assignment(s)</span>}
                <Button size="sm" variant="ghost" onClick={() => selectBy(g.projectId ? { kind: 'project', projectId: g.projectId } : { kind: 'unassigned' }, true)}>
                  Select group
                </Button>
                {p && <ProjectActions p={p} busy={busy} onRun={runProject} onRestore={() => void run(async () => describeOpen(await request({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: p.id } })))} />}
              </div>
              {p && p.research.pendingConfirmations.length > 0 && (
                <ul className="pending" data-testid={`tab-centre-pending-${p.id}`}>
                  {p.research.pendingConfirmations.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
              )}
              {p && p.research.blocked.length > 0 && (
                <ul className="muted" data-testid={`tab-centre-blocked-${p.id}`}>
                  {p.research.blocked.map((b) => (
                    <li key={b.sessionId}>
                      {p.sessions.find((s) => s.sessionId === b.sessionId)?.label ?? b.sessionId}: {b.reason}
                    </li>
                  ))}
                </ul>
              )}
              <table className="usage-table">
                <thead>
                  <tr>
                    <th>
                      <span className="sr-only">Select</span>
                    </th>
                    <th>Provider</th>
                    <th>Tab</th>
                    <th>Session</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {g.tabs.map((t) => (
                    <TabRow key={t.tabId} t={t} project={t.mapping ? projectOf(t.mapping.projectId) : undefined} projects={projects} checked={selected.has(t.tabId)} busy={busy} onToggle={() => toggle(t.tabId)} run={run} />
                  ))}
                  {g.missing.map((m) => (
                    <tr key={`missing-${m.sessionId}`} data-testid={`tab-centre-missing-${m.projectId}-${m.sessionId}`}>
                      <td />
                      <td>
                        <Badge tone={PROVIDER_BADGE[m.platform].tone} title={PROVIDER_BADGE[m.platform].name}>
                          {PROVIDER_BADGE[m.platform].short}
                        </Badge>
                      </td>
                      <td className="muted">No tab open</td>
                      <td>
                        {m.label} · {m.role === 'coordinator' ? 'Coordinator' : 'Researcher'}
                      </td>
                      <td>
                        <Badge tone="warning">Missing</Badge>
                      </td>
                      <td>
                        {!m.hold && (
                          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => describeOpen(await request({ type: 'loopTabsOpen', scope: { kind: 'session', projectId: m.projectId, sessionId: m.sessionId } })))}>
                            Restore
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          );
        })}
        {view && groups.length === 0 && <div className="muted">No open tabs and no configured sessions.</div>}
      </div>
    </Card>
  );
}

const IMPORT_TEXT: Record<UiResponseMap['loopTabsImportPreview']['rows'][number]['status'], string> = {
  open: 'will open in a new background tab',
  already_open: 'already open (not opened again)',
  duplicate_in_list: 'repeated in the list (opened once)',
  not_conversation: 'not an existing conversation (new-chat or other page)',
  invalid: 'not a supported conversation link',
};

function describeOpen(r: UiResponseMap['loopTabsOpen']): string {
  if (!r.executed) return r.warning ?? 'Nothing was opened.';
  return `Opened ${r.opened}, reused ${r.reused}.${r.warning ? ` ${r.warning}` : ''}`;
}

function ProjectActions({ p, busy, onRun, onRestore }: { p: TabCentreProject; busy: boolean; onRun: (p: TabCentreProject, a: 'start' | 'pause' | 'resume') => void; onRestore: () => void }) {
  return (
    <span className="row" role="group" aria-label={`${p.name} actions`}>
      {p.gate.allowed && (
        <Button size="sm" variant="primary" disabled={busy} onClick={() => onRun(p, 'start')} data-testid={`tab-centre-start-${p.id}`}>
          Start
        </Button>
      )}
      {p.loopStatus === 'running' && (
        <Button size="sm" disabled={busy} onClick={() => onRun(p, 'pause')} data-testid={`tab-centre-pause-${p.id}`}>
          Pause project
        </Button>
      )}
      {p.loopStatus === 'paused' && (
        <Button size="sm" disabled={busy} onClick={() => onRun(p, 'resume')} data-testid={`tab-centre-resume-${p.id}`}>
          Resume project
        </Button>
      )}
      {!p.archived && (
        <Button size="sm" variant="ghost" disabled={busy} onClick={onRestore} data-testid={`tab-centre-restore-${p.id}`}>
          Restore missing tabs
        </Button>
      )}
    </span>
  );
}

function TabRow({ t, project, projects, checked, busy, onToggle, run }: { t: InventoryTab; project?: TabCentreProject; projects: TabCentreProject[]; checked: boolean; busy: boolean; onToggle: () => void; run: (fn: () => Promise<string | void>) => Promise<void> }) {
  const [assigning, setAssigning] = useState(false);
  const [target, setTarget] = useState<{ projectId: string; sessionId: string }>({ projectId: '', sessionId: '' });
  const badge = PROVIDER_BADGE[t.provider];
  const research = t.mapping && project ? project.research.sessions.find((s) => s.sessionId === t.mapping!.sessionId) : undefined;
  const paused = research?.status === 'paused';
  const title = t.title || t.domain || 'Untitled tab';
  const targetProject = projects.find((p) => p.id === target.projectId);
  const assign = () =>
    run(async () => {
      if (!targetProject) return;
      const session = target.sessionId === 'new' ? 'a new researcher' : (targetProject.sessions.find((s) => s.sessionId === target.sessionId)?.label ?? target.sessionId);
      if (!window.confirm(`Assign this conversation to ${targetProject.name} as ${session}? The project's configuration is changed; nothing is sent.`)) return;
      const r = await request({ type: 'loopTabsAssign', tabId: t.tabId, projectId: targetProject.id, sessionId: target.sessionId, ...(targetProject.revision !== undefined && { expectedRevision: targetProject.revision }), confirmed: true });
      setAssigning(false);
      return `Assigned to ${targetProject.name} (${r.sessionId}).`;
    });
  return (
    <tr data-testid={`tab-centre-tab-${t.tabId}`} aria-selected={checked}>
      <td>
        <input type="checkbox" checked={checked} onChange={onToggle} aria-label={`Select ${title}`} data-testid={`tab-centre-check-${t.tabId}`} />
      </td>
      <td>
        <Badge tone={badge.tone} title={badge.name}>
          {badge.short}
        </Badge>
      </td>
      <td>
        <div className="truncate" title={title}>
          {title} {t.active && <Badge tone="success">Active</Badge>} {t.duplicateOf !== undefined && <Badge tone="warning">Duplicate</Badge>}
        </div>
        <div className="muted truncate" title={t.url}>
          {t.domain} · <span data-testid={`tab-centre-url-${t.tabId}`}>{t.url}</span>
        </div>
      </td>
      <td>
        {t.mapping ? (
          <>
            {t.mapping.label} · {t.mapping.role === 'coordinator' ? 'Coordinator' : 'Researcher'}
          </>
        ) : (
          <span className="muted">Not assigned</span>
        )}
      </td>
      <td>
        {research ? <Badge tone={STATUS_TONE[research.status]}>{STATUS_TEXT[research.status]}</Badge> : <span className="muted">—</span>}
        {research && research.activeAssignments > 0 && <span className="muted"> {research.activeAssignments} active</span>}
        {t.attention && <span className="muted"> needs attention</span>}
      </td>
      <td>
        <span className="row wrap">
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => void (await request({ type: 'loopTabsFocus', tabId: t.tabId })))}>
            Focus
          </Button>
          {t.mapping && project && (
            <Button size="sm" variant="ghost" disabled={busy} data-testid={`tab-centre-session-pause-${t.tabId}`} onClick={() => void run(async () => void (await request({ type: 'loopTabsPauseSession', projectId: project.id, sessionId: t.mapping!.sessionId, paused: !paused })))}>
              {paused ? 'Resume session' : 'Pause session'}
            </Button>
          )}
          {t.conversation && t.duplicateOf === undefined && t.provider !== 'other' && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setAssigning((v) => !v)} data-testid={`tab-centre-assign-${t.tabId}`} aria-expanded={assigning}>
              {t.mapping ? 'Reassign' : 'Assign'}
            </Button>
          )}
        </span>
        {assigning && (
          <span className="row wrap" role="group" aria-label="Assign to a project session">
            <Select aria-label="Project" value={target.projectId} onChange={(e) => setTarget({ projectId: e.target.value, sessionId: '' })} data-testid={`tab-centre-assign-project-${t.tabId}`}>
              <option value="">Project…</option>
              {projects
                .filter((p) => !p.archived)
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
            </Select>
            <Select aria-label="Session" value={target.sessionId} onChange={(e) => setTarget((x) => ({ ...x, sessionId: e.target.value }))} data-testid={`tab-centre-assign-session-${t.tabId}`}>
              <option value="">Session…</option>
              {targetProject?.sessions
                .filter((s) => s.platform === t.provider && !(targetProject.linked && s.role === 'coordinator'))
                .map((s) => (
                  <option key={s.sessionId} value={s.sessionId}>
                    {s.label} ({s.role === 'coordinator' ? 'coordinator' : 'researcher'})
                  </option>
                ))}
              {targetProject?.linked && t.provider !== 'chatgpt' && <option value="new">New researcher</option>}
            </Select>
            <Button size="sm" variant="primary" disabled={busy || !target.projectId || !target.sessionId} onClick={() => void assign()} data-testid={`tab-centre-assign-confirm-${t.tabId}`}>
              Assign
            </Button>
          </span>
        )}
      </td>
    </tr>
  );
}
