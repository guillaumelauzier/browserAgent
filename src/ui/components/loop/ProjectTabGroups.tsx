import { useCallback, useEffect, useState } from 'react';
import { TAB_GROUP_COLORS, type GroupCloseTab, type TabGroupColor } from '../../../research/loop/projectTabGroups';
import type { TabCentreProject } from '../../../research/loop/tabInventory';
import type { UiResponseMap } from '../../../shared/types/messages';
import { request } from '../../api/client';
import { Badge, Button, Select } from '../primitives';
import { errText } from '../research/labels';

/** Approximate swatches of Chrome's group colours (display only; Chrome draws the real ones). */
const SWATCH: Record<TabGroupColor, string> = {
  grey: '#5f6368',
  blue: '#1a73e8',
  red: '#d93025',
  yellow: '#f9ab00',
  green: '#188038',
  pink: '#d01884',
  purple: '#a142f4',
  cyan: '#007b83',
  orange: '#fa903e',
};
const COLOR_NAME: Record<TabGroupColor, string> = { grey: 'Grey', blue: 'Blue', red: 'Red', yellow: 'Yellow', green: 'Green', pink: 'Pink', purple: 'Purple', cyan: 'Cyan', orange: 'Orange' };
const CLOSE_REASON: Record<GroupCloseTab['reason'], string> = {
  opened_by_extension: 'opened by BrowserAgent: closed',
  owner_tab: 'your tab: ungrouped, stays open',
  left_conversation: 'left its conversation: ungrouped, stays open',
  unmapped_in_group: 'not a session tab: ungrouped, stays open',
};

type Groups = UiResponseMap['loopTabsGroups'];
type OpenPreview = UiResponseMap['loopTabsPreview'];

/**
 * Project tab groups (#66 follow-up, owner decisions 2026-12-19): one named,
 * coloured Chrome tab group per project. The owner picks each project's
 * colour, collapses or expands it, moves the project's mapped tabs into it,
 * opens or restores several projects at once (one confirmation, staggered
 * batches) and closes a project's group: research paused first, tabs
 * BrowserAgent opened closed, the owner's own tabs ungrouped and kept.
 * Nothing here sends a message or starts research.
 */
export function ProjectTabGroups({ projects, busy, run, refreshKey }: { projects: TabCentreProject[]; busy: boolean; run: (fn: () => Promise<string | void>) => Promise<void>; refreshKey: number }) {
  const [groups, setGroups] = useState<Groups | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [openPreview, setOpenPreview] = useState<{ projectIds: string[]; plan: OpenPreview } | null>(null);
  const [closing, setClosing] = useState<UiResponseMap['loopTabsGroupClosePreview'] | null>(null);

  const load = useCallback(() => {
    request({ type: 'loopTabsGroups' })
      .then((g) => {
        setGroups(g);
        setError(null);
      })
      .catch((e: unknown) => setError(errText(e)));
  }, []);
  useEffect(load, [load, refreshKey]);

  /** The control centre reloads after every action, which reloads this list too (refreshKey). */
  const act = run;
  const nameOf = (id: string) => groups?.find((g) => g.projectId === id)?.projectName ?? projects.find((p) => p.id === id)?.name ?? id;

  const setStyle = (projectId: string, patch: { color?: TabGroupColor; collapsed?: boolean }) => act(async () => void (await request({ type: 'loopTabsGroupStyle', projectId, ...patch })));
  const move = (projectId: string) =>
    act(async () => {
      const r = await request({ type: 'loopTabsGroupMove', projectId });
      return r.moved || r.kept ? `${nameOf(projectId)}: moved ${r.moved} tab(s) into the group${r.kept ? `, ${r.kept} left where they are` : ''}.` : `${nameOf(projectId)} has no open session tab to move.`;
    });

  /** Open or restore the selected projects: one preview, one confirmation for the whole set. */
  const openSelected = () =>
    act(async () => {
      const projectIds = [...selected];
      const plan = await request({ type: 'loopTabsPreview', scope: { kind: 'projects', projectIds } });
      if (!plan.ok || plan.requiresConfirmation) {
        setOpenPreview({ projectIds, plan });
        return;
      }
      return describe(await request({ type: 'loopTabsOpen', scope: { kind: 'projects', projectIds } }));
    });
  const confirmOpen = () =>
    openPreview &&
    act(async () => {
      const r = await request({ type: 'loopTabsOpen', scope: { kind: 'projects', projectIds: openPreview.projectIds }, confirmed: true });
      setOpenPreview(null);
      return describe(r);
    });

  const previewClose = (projectId: string) => act(async () => void setClosing(await request({ type: 'loopTabsGroupClosePreview', projectId })));
  const confirmClose = () =>
    closing &&
    act(async () => {
      const r = await request({ type: 'loopTabsGroupClose', projectId: closing.projectId, expectedStatus: closing.loopStatus, confirmed: true });
      setClosing(null);
      return `${nameOf(closing.projectId)}: ${r.paused ? 'research paused, ' : ''}closed ${r.closed} tab(s), ungrouped ${r.ungrouped}${r.failed ? `, ${r.failed} could not be changed` : ''}.`;
    });

  const willPause = closing && (closing.loopStatus === 'running' || closing.loopStatus === 'awaiting_user');
  return (
    <section className="stack" aria-label="Project tab groups" data-testid="tab-groups">
      <div className="row wrap">
        <strong>Project tab groups</strong>
        <span className="muted">One Chrome tab group per project, named after it. Tabs that are not a project&apos;s session tabs are never moved.</span>
      </div>
      <table className="usage-table">
        <thead>
          <tr>
            <th>
              <span className="sr-only">Select</span>
            </th>
            <th>Project</th>
            <th>Colour</th>
            <th>Group</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {(groups ?? []).map((g) => (
            <tr key={g.projectId} data-testid={`tab-group-${g.projectId}`}>
              <td>
                <input
                  type="checkbox"
                  checked={selected.has(g.projectId)}
                  onChange={() => setSelected((s) => (s.has(g.projectId) ? new Set([...s].filter((x) => x !== g.projectId)) : new Set([...s, g.projectId])))}
                  aria-label={`Select ${g.projectName}`}
                  data-testid={`tab-group-select-${g.projectId}`}
                />
              </td>
              <td>
                <span className="swatch" aria-hidden="true" style={{ display: 'inline-block', width: '0.8em', height: '0.8em', borderRadius: '50%', background: SWATCH[g.color], marginRight: '0.4em' }} />
                {g.title}
              </td>
              <td>
                <Select aria-label={`Colour of ${g.projectName}`} value={g.color} disabled={busy} onChange={(e) => void setStyle(g.projectId, { color: e.target.value as TabGroupColor })} data-testid={`tab-group-color-${g.projectId}`}>
                  {TAB_GROUP_COLORS.map((c) => (
                    <option key={c} value={c}>
                      {COLOR_NAME[c]}
                    </option>
                  ))}
                </Select>
                {g.colorSource === 'auto' && <span className="muted"> auto</span>}
              </td>
              <td>
                {g.groupId !== undefined ? <Badge tone="success">{g.tabs} tab(s)</Badge> : <Badge>No group</Badge>} {g.collapsed ? <span className="muted">collapsed</span> : <span className="muted">expanded</span>}
              </td>
              <td>
                <span className="row wrap">
                  <Button size="sm" variant="ghost" disabled={busy} aria-pressed={g.collapsed} onClick={() => void setStyle(g.projectId, { collapsed: !g.collapsed })} data-testid={`tab-group-collapse-${g.projectId}`}>
                    {g.collapsed ? 'Expand' : 'Collapse'}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy || g.mappedTabs === 0} onClick={() => void move(g.projectId)} data-testid={`tab-group-move-${g.projectId}`}>
                    Move session tabs into group
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void previewClose(g.projectId)} data-testid={`tab-group-close-${g.projectId}`}>
                    Close group…
                  </Button>
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row wrap">
        <Button size="sm" disabled={busy || selected.size === 0} onClick={() => void openSelected()} data-testid="tab-groups-open-selected">
          Open or restore selected projects ({selected.size})
        </Button>
      </div>

      {openPreview && (
        <div className="confirm-box" data-testid="tab-groups-open-preview">
          <div className="strong">{openPreview.plan.ok ? `${openPreview.plan.newTabs} new tab(s) will be opened for ${openPreview.projectIds.length} project(s), in staggered batches` : 'These projects cannot be opened'}</div>
          {!openPreview.plan.ok && <div className="banner-danger small">{openPreview.plan.reason}</div>}
          <div className="muted">Opening tabs sends nothing and starts no research.</div>
          <div className="row end">
            <Button size="sm" variant="ghost" onClick={() => setOpenPreview(null)}>
              Cancel
            </Button>
            {openPreview.plan.ok && (
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void confirmOpen()} data-testid="tab-groups-open-confirm">
                Open {openPreview.plan.newTabs} tabs
              </Button>
            )}
          </div>
        </div>
      )}

      {closing && (
        <div className="confirm-box" role="dialog" aria-label={`Close the tab group of ${nameOf(closing.projectId)}`} data-testid="tab-group-close-dialog">
          <div className="strong">Close the tab group of {nameOf(closing.projectId)}?</div>
          {willPause && <div className="pending">The project&apos;s research is paused first. Nothing new is sent until you resume.</div>}
          {closing.tabs.length === 0 ? (
            <div className="muted">No tab would change.</div>
          ) : (
            <ul data-testid="tab-group-close-list">
              {closing.tabs.map((t) => (
                <li key={t.tabId} data-testid={`tab-group-close-tab-${t.tabId}`}>
                  {t.title || 'Untitled tab'}
                  {t.label && ` · ${t.label}`} — {CLOSE_REASON[t.reason]}
                </li>
              ))}
            </ul>
          )}
          <div className="muted">Tabs outside the group that BrowserAgent did not open are not touched.</div>
          <div className="row end">
            <Button size="sm" variant="ghost" onClick={() => setClosing(null)}>
              Cancel
            </Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void confirmClose()} data-testid="tab-group-close-confirm">
              {willPause ? 'Pause research and close group' : 'Close group'}
            </Button>
          </div>
        </div>
      )}
      {error && (
        <div className="banner-danger small" role="alert">
          {error}
        </div>
      )}
    </section>
  );
}

function describe(r: UiResponseMap['loopTabsOpen']): string {
  if (!r.executed) return r.warning ?? 'Nothing was opened.';
  return `Opened ${r.opened}, reused ${r.reused}.${r.warning ? ` ${r.warning}` : ''}`;
}
