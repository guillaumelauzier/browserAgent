import { useId } from 'react';
import type { DraftRow, ProjectDraft } from '../../../research/orchestration/configDraft';
import type { ResearcherProvider } from '../../../research/orchestration/registry';
import { PROVIDER_NAME, rosterCounts, type LinkProblems, type MappingProblems } from '../../../research/orchestration/setupWizard';
import type { SessionTabPreviewRow } from '../../../research/loop/SessionTabPlan';
import type { AuthorizedStartGate } from '../../../research/loop/sessionTabs';
import type { SessionTabOpenView, WizardTabsPreview } from '../../../shared/types/messages';
import { Button, Input, Select, TextArea } from '../primitives';

/**
 * Presentational steps of the project setup wizard (SetupWizard.tsx). They
 * render inputs, inline problems and previews; every request goes through the
 * container. Conversation, Drive and Sheets links appear only inside their
 * input fields, never in text.
 */

const LINK_PLACEHOLDER: Record<'chatgpt' | ResearcherProvider, string> = {
  chatgpt: 'https://chatgpt.com/c/…',
  perplexity: 'https://www.perplexity.ai/search/…',
  gemini: 'https://gemini.google.com/app/…',
};

/** A labelled input with its problem tied to it (aria-describedby, aria-invalid). */
export function LabelledInput({ label, value, onChange, problem, hint, placeholder, disabled, multiline }: { label: string; value: string; onChange: (v: string) => void; problem?: string | undefined; hint?: string; placeholder?: string; disabled?: boolean; multiline?: boolean }) {
  const id = useId();
  const errId = `${id}-err`;
  const hintId = `${id}-hint`;
  const describedBy = [problem && errId, hint && hintId].filter(Boolean).join(' ') || undefined;
  const common = { id, value, placeholder, disabled, 'aria-invalid': problem ? true : undefined, 'aria-describedby': describedBy } as const;
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      {multiline ? <TextArea rows={2} {...common} onChange={(e) => onChange(e.target.value)} /> : <Input {...common} onChange={(e) => onChange(e.target.value)} />}
      {hint && (
        <span id={hintId} className="field-hint">
          {hint}
        </span>
      )}
      {problem && (
        <span id={errId} className="error-text small" role="alert">
          {problem}
        </span>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Step 2: links                                                       */
/* ------------------------------------------------------------------ */

export interface LinksStepProps {
  draft: ProjectDraft;
  problems: LinkProblems;
  paste: string;
  pasteNotes: string[];
  onCoordinator: (url: string) => void;
  onRow: (i: number, patch: Partial<DraftRow>) => void;
  onAdd: (provider: ResearcherProvider) => void;
  onRemove: (i: number) => void;
  onPaste: (text: string) => void;
  onAssignPaste: () => void;
}

export function WizardLinksStep(p: LinksStepProps) {
  const counts = rosterCounts(p.draft.rows);
  return (
    <div className="stack" data-testid="wizard-links">
      <LabelledInput
        label="ChatGPT coordinator conversation"
        value={p.draft.coordinatorUrl}
        onChange={p.onCoordinator}
        problem={p.problems.coordinator}
        placeholder={LINK_PLACEHOLDER.chatgpt}
        disabled={!!p.draft.projectId}
        hint={p.draft.projectId ? 'Replacing the coordinator of a saved project is a rollover, not an edit.' : 'An existing conversation: the extension never creates one.'}
      />
      <div className="small" data-testid="wizard-roster-counts">
        1 coordinator · {counts.perplexity} Perplexity · {counts.gemini} Gemini{counts.disabled ? ` · ${counts.disabled} disabled` : ''} · {counts.required} required
      </div>
      <table className="table small">
        <caption className="sr-only">Researchers</caption>
        <thead>
          <tr>
            <th scope="col">Provider</th>
            <th scope="col">Label</th>
            <th scope="col">Conversation link</th>
            <th scope="col">Role</th>
            <th scope="col">Priority</th>
            <th scope="col">On</th>
            <th scope="col">Required</th>
            <th scope="col">
              <span className="sr-only">Remove</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {p.draft.rows.map((r, i) => (
            <LinkRow key={r.id ?? `new-${i}`} row={r} index={i} problem={p.problems.rows[i]} onRow={p.onRow} onRemove={p.onRemove} />
          ))}
        </tbody>
      </table>
      <div className="row gap">
        <Button size="sm" onClick={() => p.onAdd('perplexity')}>
          Add Perplexity
        </Button>
        <Button size="sm" onClick={() => p.onAdd('gemini')}>
          Add Gemini
        </Button>
      </div>
      <details>
        <summary>Paste many links at once</summary>
        <div className="stack">
          <LabelledInput label="Links, one per line" value={p.paste} onChange={p.onPaste} multiline hint="Each link goes to its provider by its address: ChatGPT to the coordinator, Perplexity and Gemini into empty rows first, then new rows. Nothing is saved yet." />
          <div className="row gap">
            <Button size="sm" onClick={p.onAssignPaste} disabled={!p.paste.trim()}>
              Assign links
            </Button>
          </div>
          {p.pasteNotes.length > 0 && (
            <ul className="small" data-testid="wizard-paste-notes" aria-live="polite">
              {p.pasteNotes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          )}
        </div>
      </details>
    </div>
  );
}

function LinkRow({ row: r, index: i, problem, onRow, onRemove }: { row: DraftRow; index: number; problem: string | undefined; onRow: LinksStepProps['onRow']; onRemove: LinksStepProps['onRemove'] }) {
  const id = useId();
  const name = r.label || `row ${i + 1}`;
  return (
    <tr data-testid="wizard-row">
      <td>
        <Select aria-label={`Provider of ${name}`} value={r.provider} disabled={!!r.id} onChange={(e) => onRow(i, { provider: e.target.value as ResearcherProvider })}>
          <option value="perplexity">Perplexity</option>
          <option value="gemini">Gemini</option>
        </Select>
      </td>
      <td>
        <Input aria-label={`Label of row ${i + 1}`} value={r.label} onChange={(e) => onRow(i, { label: e.target.value })} />
      </td>
      <td>
        <Input
          aria-label={`Conversation link of ${name}`}
          value={r.conversationUrl}
          placeholder={LINK_PLACEHOLDER[r.provider]}
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem ? `${id}-err` : undefined}
          onChange={(e) => onRow(i, { conversationUrl: e.target.value })}
        />
        {problem && (
          <div id={`${id}-err`} className="error-text small" data-testid="wizard-row-problem">
            {problem}
          </div>
        )}
      </td>
      <td>
        <Input aria-label={`Role of ${name}`} value={r.role} onChange={(e) => onRow(i, { role: e.target.value })} />
      </td>
      <td>
        <Input aria-label={`Priority of ${name}`} type="number" min={0} max={100} value={r.priority} onChange={(e) => onRow(i, { priority: Math.round(Number(e.target.value)) })} />
      </td>
      <td>
        <input type="checkbox" aria-label={`${name} enabled`} checked={r.enabled} onChange={(e) => onRow(i, { enabled: e.target.checked, ...(!e.target.checked && { required: false }) })} />
      </td>
      <td>
        <input type="checkbox" aria-label={`${name} required`} checked={r.required} disabled={!r.enabled} onChange={(e) => onRow(i, { required: e.target.checked })} />
      </td>
      <td>
        <Button size="sm" aria-label={`Remove ${name}`} onClick={() => onRemove(i)}>
          Remove
        </Button>
      </td>
    </tr>
  );
}

/* ------------------------------------------------------------------ */
/* Step 4: Drive and register                                          */
/* ------------------------------------------------------------------ */

export interface Mapping {
  driveFolder: string;
  registerSpreadsheet: string;
  registerSheet: string;
  registerCells: string;
}

export interface SheetCheck {
  state: 'idle' | 'checking' | 'ok' | 'error';
  /** Owner-facing result; a spreadsheet title and sheet names, never an ID or link. */
  text?: string;
  sheets?: string[];
}

export function WizardMappingStep({ mapping, problems, required, check, onChange, onCheck }: { mapping: Mapping; problems: MappingProblems; required: boolean; check: SheetCheck; onChange: (patch: Partial<Mapping>) => void; onCheck?: (() => void) | undefined }) {
  return (
    <div className="stack" data-testid="wizard-mapping">
      <p className="muted small">Stored only in this browser. {required ? 'Linking a research loop needs the folder and the register (you choose the loop in the review).' : 'Optional while no research loop is linked.'}</p>
      <LabelledInput label="Google Drive folder (link or ID)" value={mapping.driveFolder} onChange={(v) => onChange({ driveFolder: v })} problem={problems.driveFolder} placeholder="https://drive.google.com/drive/folders/…" hint="The folder researchers publish to. The extension reads it to verify each document; it never writes." />
      <LabelledInput label="Master register spreadsheet (link or ID)" value={mapping.registerSpreadsheet} onChange={(v) => onChange({ registerSpreadsheet: v })} problem={problems.registerSpreadsheet} placeholder="https://docs.google.com/spreadsheets/d/…" />
      <div className="row gap">
        <LabelledInput label="Register sheet name" value={mapping.registerSheet} onChange={(v) => onChange({ registerSheet: v })} placeholder="Register" problem={problems.registerRange} />
        <LabelledInput label="Register cells" value={mapping.registerCells} onChange={(v) => onChange({ registerCells: v })} placeholder="A1:H" />
      </div>
      {check.sheets && check.sheets.length > 0 && (
        <Select aria-label="Sheets in the register" value="" onChange={(e) => e.target.value && onChange({ registerSheet: e.target.value })}>
          <option value="">Use a sheet of this spreadsheet…</option>
          {check.sheets.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </Select>
      )}
      {onCheck && (
        <div className="row gap">
          <Button size="sm" onClick={onCheck} disabled={check.state === 'checking' || !mapping.registerSpreadsheet.trim() || !!problems.registerSpreadsheet}>
            Check access
          </Button>
          <span className="muted small">Read-only: reads the spreadsheet&apos;s title and sheet names through your Google connection.</span>
        </div>
      )}
      {check.text && (
        <div className={check.state === 'error' ? 'error-text small' : 'small'} data-testid="wizard-sheet-check" role="status">
          {check.text}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Step 5: tab preview                                                 */
/* ------------------------------------------------------------------ */

const ACTION_TEXT: Record<SessionTabPreviewRow['action'], string> = { open: 'New tab', reuse: 'Reuse open tab', skip: 'Skipped', reject: 'Refused' };
const REASON_TEXT: Record<NonNullable<SessionTabPreviewRow['reason']>, string> = {
  invalid_url: 'invalid link',
  wrong_account: 'wrong account',
  duplicate_session: 'duplicate session',
  duplicate_conversation: 'conversation used twice',
  ambiguous_tabs: 'several tabs on it',
  missing_identity: 'missing identity',
  disabled: 'disabled',
  archived: 'archived',
  needs_attention: 'needs attention',
  not_associated: 'no previous tab',
  restore_off: 'restore off',
  rollover_in_progress: 'coordinator rollover in progress',
};

/** What saving and linking would open: counts, reuse, grouping, background and the confirmation threshold. */
export function WizardTabPreview({ preview }: { preview: WizardTabsPreview }) {
  if (!preview.ok) {
    return (
      <ul className="error-text small" data-testid="wizard-tabs-problems">
        {preview.problems.map((p, i) => (
          <li key={i}>{p}</li>
        ))}
      </ul>
    );
  }
  const { plan, prefs, limits } = preview;
  const reuse = plan.preview.filter((r) => r.action === 'reuse').length;
  const skipped = plan.preview.filter((r) => r.action === 'skip').length;
  return (
    <div className="stack small" data-testid="wizard-tabs-preview">
      <dl className="facts">
        <dt>Sessions</dt>
        <dd data-testid="wizard-tabs-count">{plan.preview.length}</dd>
        <dt>New tabs</dt>
        <dd data-testid="wizard-tabs-new">{plan.newTabs}</dd>
        <dt>Reused tabs</dt>
        <dd data-testid="wizard-tabs-reuse">{reuse}</dd>
        {skipped > 0 && (
          <>
            <dt>Skipped</dt>
            <dd>{skipped}</dd>
          </>
        )}
        <dt>Grouping</dt>
        <dd data-testid="wizard-tabs-group">{prefs.groupByProject ? 'One tab group for this project' : 'No tab group'}</dd>
        <dt>Focus</dt>
        <dd data-testid="wizard-tabs-background">{prefs.openInBackground ? 'Opened in the background' : 'May take focus'}</dd>
        <dt>When</dt>
        <dd data-testid="wizard-tabs-when">{prefs.autoOpenOnSave ? 'Right after saving (your "open on save" preference)' : 'When you click "Open sessions" after saving'}</dd>
        <dt>Confirmation</dt>
        <dd data-testid="wizard-tabs-threshold">
          {plan.requiresConfirmation ? `Needed: more than ${limits.confirmAbove} new tabs. You will see this list and confirm before anything opens.` : `Not needed (${limits.confirmAbove} new tabs or fewer).`}
        </dd>
      </dl>
      {!plan.ok && plan.reason && (
        <div className="banner-danger small" role="alert" data-testid="wizard-tabs-refused">
          {plan.reason}
        </div>
      )}
      {plan.notice && <div className="muted">{plan.notice}</div>}
      <TabPlanTable rows={plan.preview} />
      <div className="muted">Opening a tab is navigation only: nothing is typed or sent, and research does not start.</div>
    </div>
  );
}

export function TabPlanTable({ rows }: { rows: SessionTabPreviewRow[] }) {
  return (
    <table className="usage-table">
      <caption className="sr-only">Session tabs</caption>
      <thead>
        <tr>
          <th scope="col">Session</th>
          <th scope="col">Role</th>
          <th scope="col">Provider</th>
          <th scope="col">Action</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={`${r.projectId}/${r.sessionId}`}>
            <td>{r.label}</td>
            <td>{r.role === 'coordinator' ? 'Coordinator' : 'Researcher'}</td>
            <td>{PROVIDER_NAME[r.platform]}</td>
            <td>
              {ACTION_TEXT[r.action]}
              {r.reason && <span className="muted"> ({REASON_TEXT[r.reason]})</span>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/* ------------------------------------------------------------------ */
/* Step 6: what happened, and the start gate                           */
/* ------------------------------------------------------------------ */

export interface FinishLine {
  key: string;
  ok: boolean;
  text: string;
}

export function WizardFinishLog({ lines }: { lines: FinishLine[] }) {
  return (
    <ul className="small" data-testid="wizard-finish-log" aria-live="polite">
      {lines.map((l) => (
        <li key={l.key} data-testid={`wizard-finish-${l.key}`} className={l.ok ? '' : 'error-text'}>
          {l.ok ? '✓ ' : '✗ '}
          {l.text}
        </li>
      ))}
    </ul>
  );
}

export function openResultText(r: SessionTabOpenView): string {
  if (r.executed) return `Opened ${r.opened}, reused ${r.reused}.${r.warning ? ` ${r.warning}` : ''}`;
  if (r.plan.ok && r.plan.requiresConfirmation) return `${r.plan.newTabs} new tabs wait for your confirmation.`;
  return `Nothing was opened.${r.warning ? ` ${r.warning}` : ''}`;
}

/**
 * The existing start gate (authorizedStartGate): the Start button exists only
 * when the owner's preference is on and every gate passes; it starts only on
 * the owner's click.
 */
export function WizardStartGate({ gate, offer, busy, onStart, onRefresh }: { gate: AuthorizedStartGate; offer: boolean; busy: boolean; onStart: () => void; onRefresh: () => void }) {
  return (
    <div className="stack small" data-testid="wizard-start">
      {!offer && <div className="muted">Starting from here is off: turn on &quot;Offer to start authorized research&quot; in the tab preferences, or start from the loop dashboard.</div>}
      {gate.allowed ? (
        <div data-testid="wizard-start-ready">Every gate passes. Research starts only when you click Start.</div>
      ) : (
        <div>
          <div className="strong">Not ready to start:</div>
          <ul data-testid="wizard-start-reasons">
            {gate.reasons.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </div>
      )}
      <div className="row gap">
        <Button size="sm" onClick={onRefresh} disabled={busy}>
          Check again
        </Button>
        {offer && gate.allowed && (
          <Button size="sm" variant="primary" data-testid="wizard-start-authorized" disabled={busy} onClick={onStart}>
            Start authorized research
          </Button>
        )}
      </div>
    </div>
  );
}
