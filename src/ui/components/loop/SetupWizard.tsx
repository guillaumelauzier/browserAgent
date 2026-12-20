import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sameConversation } from '../../../research/loop/identity';
import type { AuthorizedStartGate, SessionTabNotice } from '../../../research/loop/sessionTabs';
import type { LoopProject } from '../../../research/loop/types';
import { draftFromProject, newProjectDraft, newRow, type DraftPreview, type DraftRow, type ProjectDraft } from '../../../research/orchestration/configDraft';
import { projectScope, type PromptLibraryView, type PromptVersion } from '../../../research/orchestration/promptLibrary';
import type { RegistryProject, ResearcherProvider } from '../../../research/orchestration/registry';
import {
  applyPasteMany,
  hasLinkProblems,
  hasMappingProblems,
  linkProblems,
  mappingProblems,
  registerRangeOf,
  splitPasteMany,
  splitRegisterRange,
  spreadsheetIdFrom,
  type WizardLoopRef,
} from '../../../research/orchestration/setupWizard';
import type { SessionTabPreview, WizardTabsPreview } from '../../../shared/types/messages';
import { request } from '../../api/client';
import { Badge, Button, Card, Select, TextArea } from '../primitives';
import { errText } from '../research/labels';
import { PreviewView } from './ProjectRegistryEditor';
import {
  LabelledInput,
  TabPlanTable,
  WizardFinishLog,
  WizardLinksStep,
  WizardMappingStep,
  WizardStartGate,
  WizardTabPreview,
  openResultText,
  type FinishLine,
  type Mapping,
  type SheetCheck,
} from './SetupWizardSteps';

/**
 * Project setup wizard (#29, #30, #66): a guided path over the existing
 * pieces, with no configuration system of its own.
 *
 *   1. Project: new, or edit a stored researcher pool.
 *   2. Links: coordinator plus researchers (4 Perplexity + 4 Gemini to start,
 *      any number), inline validation, "paste many".
 *   3. Master prompt: the prompt library (`orchPrompt*`).
 *   4. Drive folder and master register (local format checks; an optional
 *      read-only "Check access" through `sheetsOpen`).
 *   5. Review: roster diff and destructive confirmation (`orchPreview`), the
 *      session tabs that would open (`wizardTabsPreview`, planning only), and
 *      the research loop to link.
 *   6. Save and start: `orchSave` (local IndexedDB), the prompt choice, the
 *      loop (`loopCreate` / `loopLinkRegistry`), session tabs per the owner's
 *      preferences (`loopTabsOpen`), then the existing start gate. Research
 *      starts only when the owner clicks Start.
 *
 * The draft lives in component state only (never localStorage), and links are
 * shown only inside their input fields.
 */

/** How long the finish step waits for orchSave's after-save tab hook before reading the tab state. */
const AFTER_SAVE_WAIT_MS = 1_500;

const STEPS = ['Project', 'Links', 'Master prompt', 'Drive and register', 'Review', 'Save and start'] as const;
type Step = 0 | 1 | 2 | 3 | 4 | 5;

type PromptChoice = { mode: 'inherit' } | { mode: 'version'; versionId: string } | { mode: 'new'; baseVersionId: string | null; template: string; note: string };
type LinkChoice = { mode: 'new' } | { mode: 'existing'; loopId: string } | { mode: 'none' };

const loopRef = (l: LoopProject): WizardLoopRef => ({
  id: l.id,
  name: l.config.projectName,
  urls: [l.config.coordinatorUrl, ...Object.values(l.config.agents).flatMap((a) => (a.url ? [a.url] : []))],
  ...(l.orchestration && { registryProjectId: l.orchestration.registryProjectId }),
});

const short = (digest: string) => digest.slice(0, 12);

function mappingOf(d: ProjectDraft): Mapping {
  const { sheet, cells } = splitRegisterRange(d.registerRange);
  return { driveFolder: d.driveFolder, registerSpreadsheet: d.registerSpreadsheetId, registerSheet: sheet, registerCells: cells };
}

/** The draft the routes see: the mapping folded in (a Sheets link becomes its ID). */
function effectiveDraft(d: ProjectDraft, m: Mapping): ProjectDraft {
  const raw = m.registerSpreadsheet.trim();
  return { ...d, driveFolder: m.driveFolder.trim(), registerSpreadsheetId: raw ? (spreadsheetIdFrom(raw) ?? raw) : '', registerRange: raw ? registerRangeOf(m.registerSheet, m.registerCells) : '' };
}

export function SetupWizard({ onClose, onDone }: { onClose: () => void; onDone: (loopId: string | null) => void }) {
  const [step, setStep] = useState<Step>(0);
  const [projects, setProjects] = useState<RegistryProject[]>([]);
  const [loops, setLoops] = useState<LoopProject[]>([]);
  const [draft, setDraft] = useState<ProjectDraft>(() => newProjectDraft());
  const [mapping, setMapping] = useState<Mapping>(() => mappingOf(newProjectDraft()));
  const [showEmpty, setShowEmpty] = useState(false);
  const [paste, setPaste] = useState('');
  const [pasteNotes, setPasteNotes] = useState<string[]>([]);
  const [library, setLibrary] = useState<PromptLibraryView | null>(null);
  const [prompt, setPrompt] = useState<PromptChoice>({ mode: 'inherit' });
  const [promptProblems, setPromptProblems] = useState<string[]>([]);
  const [sheetCheck, setSheetCheck] = useState<SheetCheck>({ state: 'idle' });
  const [link, setLink] = useState<LinkChoice>({ mode: 'new' });
  const [review, setReview] = useState<{ preview: DraftPreview; tabs: WizardTabsPreview } | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [lines, setLines] = useState<FinishLine[]>([]);
  const [saved, setSaved] = useState<{ project: RegistryProject; loopId: string | null } | null>(null);
  /** A large batch waiting for the owner's confirmation (preview only, nothing opened). */
  const [pendingTabs, setPendingTabs] = useState<SessionTabPreview | null>(null);
  const [tabs, setTabs] = useState<{ open: number; total: number; notice?: SessionTabNotice } | null>(null);
  const [gate, setGate] = useState<{ gate: AuthorizedStartGate; offer: boolean; status: LoopProject['status'] } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  const reload = useCallback(async () => {
    const [pl, ll] = await Promise.all([request({ type: 'orchList' }), request({ type: 'loopList' })]);
    setProjects(pl);
    setLoops(ll);
  }, []);
  useEffect(() => {
    reload().catch((e: unknown) => setProblems([errText(e)]));
  }, [reload]);

  // Moving between steps puts the keyboard focus on the step's heading.
  useEffect(() => heading.current?.focus(), [step]);

  const ctx = useMemo(() => ({ projects, loops: loops.map(loopRef), ...(link.mode === 'existing' && { linkLoopId: link.loopId }), showEmpty }), [projects, loops, link, showEmpty]);
  const lp = useMemo(() => linkProblems(draft, ctx), [draft, ctx]);
  const linkedLoop = draft.projectId ? loops.find((l) => l.orchestration?.registryProjectId === draft.projectId) : undefined;
  /** A loop will be (or already is) linked: the Drive folder and register become required. */
  const linking = linkedLoop ? true : link.mode !== 'none';
  // Step 4 checks the format only; whether a loop can be linked is decided in the review, where the choice is made.
  const mp = useMemo(() => mappingProblems(mapping, false), [mapping]);
  const linkBlocker = linking && hasMappingProblems(mappingProblems(mapping, true)) ? 'Linking a research loop needs the Drive folder and the master register (step 4). Fill them in, or choose "Save the researcher pool only".' : undefined;

  /** Any edit invalidates the review: Save needs a fresh preview. */
  const touched = () => {
    setReview(null);
    setConfirm(false);
  };
  const change = (patch: Partial<ProjectDraft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    touched();
  };
  const changeRow = (i: number, patch: Partial<DraftRow>) => change({ rows: draft.rows.map((r, j) => (j === i ? { ...r, ...patch } : r)) });

  const start = (d: ProjectDraft) => {
    setDraft(d);
    setMapping(mappingOf(d));
    setPrompt({ mode: 'inherit' });
    setShowEmpty(false);
    setLink(d.projectId && loops.some((l) => l.orchestration?.registryProjectId === d.projectId) ? { mode: 'none' } : { mode: 'new' });
    touched();
  };

  const loadLibrary = useCallback(async () => {
    setLibrary(await request({ type: 'orchPromptList', ...(draft.projectId && { projectId: draft.projectId }) }));
  }, [draft.projectId]);

  /** Why the owner cannot leave step `s` yet, or undefined. Empty required fields are reported from then on. */
  const stepProblem = (s: Step): string | undefined => {
    if (s === 0 && !draft.name.trim()) return 'Give the project a name.';
    if (s === 1 && hasLinkProblems(linkProblems(draft, { ...ctx, showEmpty: true }))) return 'Fix the links marked in step 2 first.';
    if (s === 2 && prompt.mode === 'new' && promptProblems.length) return 'Fix the master prompt first.';
    if (s === 3 && hasMappingProblems(mappingProblems(mapping, false))) return 'Fix the Drive and register fields marked in step 4 first.';
    return undefined;
  };

  const go = (next: Step) => {
    setProblems([]);
    // Moving forward checks every step being left behind; Back is always allowed.
    for (let s = step; s < next; s++) {
      const problem = stepProblem(s as Step);
      if (problem) {
        setShowEmpty(true);
        setProblems([problem]);
        if (s !== step) setStep(s as Step);
        return;
      }
    }
    if (next === 2 || (next > 2 && !library)) loadLibrary().catch((e: unknown) => setProblems([errText(e)]));
    setStep(next);
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setProblems([errText(e)]);
    } finally {
      setBusy(false);
    }
  };

  /* ------------------------------ review ------------------------------ */

  const doReview = () =>
    run(async () => {
      setProblems([]);
      const d = effectiveDraft(draft, mapping);
      const loopId = link.mode === 'existing' ? link.loopId : undefined;
      const [p, tabs] = await Promise.all([request({ type: 'orchPreview', draft: d }), request({ type: 'wizardTabsPreview', draft: d, ...(loopId && { loopId }) })]);
      if (!p.ok) {
        setReview(null);
        setProblems(p.problems);
        return;
      }
      setReview({ preview: p.preview, tabs });
    });

  /* ------------------------------ save ------------------------------ */

  const log = (l: FinishLine) => setLines((xs) => [...xs.filter((x) => x.key !== l.key), l]);

  /** Session tab state, the notice of an automatic open (#153) and the existing start gate. */
  const loadGate = useCallback(async (loopId: string) => {
    const [st, v] = await Promise.all([request({ type: 'loopTabsStatus', projectId: loopId }), request({ type: 'loopGet', id: loopId })]);
    const enabled = st.rows.filter((r) => r.enabled);
    setTabs({ open: enabled.filter((r) => r.state === 'open').length, total: enabled.length, ...(st.notice && { notice: st.notice }) });
    setGate({ gate: st.gate, offer: st.prefs.startAuthorizedResearch, status: v.project.status });
  }, []);

  const save = () =>
    run(async () => {
      setLines([]);
      setPendingTabs(null);
      setTabs(null);
      setGate(null);
      const d = effectiveDraft(draft, mapping);
      // 1. The pool, in one compare-and-set write. Nothing else happens if this fails.
      const project = await request({ type: 'orchSave', draft: d, confirmDestructive: confirm });
      log({ key: 'saved', ok: true, text: `Saved "${project.name}" in this browser (${project.researchers.length} researchers, revision ${project.revision}).` });
      setDraft(draftFromProject(project));
      setReview(null);
      setConfirm(false);
      setStep(5);
      let loopId: string | null = linkedLoop?.id ?? null;
      // 2. Master prompt choice, now that the project exists.
      try {
        const scope = projectScope(project.id);
        if (prompt.mode === 'version') {
          const v = allVersions(library).find((x) => x.id === prompt.versionId);
          if (v && v.scope === scope) await request({ type: 'orchPromptActivate', scope, versionId: v.id });
          else if (v) {
            const c = await request({ type: 'orchPromptCreate', scope, template: v.template, note: `Copy of ${v.id}` });
            if (!c.ok) throw new Error(c.problems[0]);
            await request({ type: 'orchPromptActivate', scope, versionId: c.version.id });
          }
          log({ key: 'prompt', ok: true, text: 'Master prompt override activated for this project.' });
        } else if (prompt.mode === 'new') {
          const c = await request({ type: 'orchPromptCreate', scope, template: prompt.template, ...(prompt.note.trim() && { note: prompt.note }) });
          if (!c.ok) throw new Error(c.problems[0]);
          await request({ type: 'orchPromptActivate', scope, versionId: c.version.id });
          log({ key: 'prompt', ok: true, text: `Master prompt override v${c.version.version} (${short(c.version.digest)}) created and activated.` });
        } else log({ key: 'prompt', ok: true, text: 'Master prompt: unchanged (the active version is used).' });
      } catch (e) {
        log({ key: 'prompt', ok: false, text: `Master prompt not changed: ${errText(e)}` });
      }
      // 3. The research loop.
      try {
        if (!linkedLoop && link.mode === 'new') {
          const created = await request({ type: 'loopCreate', input: { projectName: project.name, ...(project.description && { description: project.description }), coordinatorUrl: project.coordinator.active.conversationUrl, ...(d.driveFolder && { driveFolder: d.driveFolder }), autoContinue: false } });
          await request({ type: 'loopLinkRegistry', id: created.id, registryProjectId: project.id });
          loopId = created.id;
          log({ key: 'loop', ok: true, text: `Research loop "${created.config.projectName}" created and linked (one wave at a time).` });
        } else if (!linkedLoop && link.mode === 'existing') {
          await request({ type: 'loopLinkRegistry', id: link.loopId, registryProjectId: project.id });
          loopId = link.loopId;
          log({ key: 'loop', ok: true, text: 'Linked to the chosen research loop.' });
        } else if (linkedLoop) log({ key: 'loop', ok: true, text: `Still linked to research loop "${linkedLoop.config.projectName}".` });
        else log({ key: 'loop', ok: true, text: 'Not linked to a research loop yet.' });
      } catch (e) {
        log({ key: 'loop', ok: false, text: `Research loop not linked: ${errText(e)}` });
      }
      setSaved({ project, loopId });
      await reload().catch(() => undefined);
      if (!loopId) return;
      // 4. Session tabs, per the owner's preferences. Navigation only.
      try {
        const prefs = await request({ type: 'loopTabsPrefs' });
        if (!prefs.autoOpenOnSave) log({ key: 'tabs', ok: true, text: 'Session tabs: opening on save is off. Use "Open sessions" below.' });
        else if (linkedLoop) {
          // The pool was already linked: orchSave's after-save hook opens its tabs (a large batch leaves a notice).
          await new Promise((r) => setTimeout(r, AFTER_SAVE_WAIT_MS));
          log({ key: 'tabs', ok: true, text: 'Session tabs: opened by the save, per your preferences (see below).' });
        } else {
          // First link: the save ran before the loop was linked, so the hook had nothing to open. Same planner, no self-confirmation.
          const r = await request({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: loopId } });
          if (!r.executed && r.plan.ok && r.plan.requiresConfirmation) setPendingTabs(r.plan);
          log({ key: 'tabs', ok: r.executed || (r.plan.ok && r.plan.requiresConfirmation), text: `Session tabs: ${openResultText(r)}` });
        }
      } catch (e) {
        log({ key: 'tabs', ok: false, text: `Session tabs not opened: ${errText(e)}` });
      }
      await loadGate(loopId).catch((e: unknown) => setProblems([errText(e)]));
    });

  /** "Open sessions": preview first; a large batch waits for the owner's confirmation, as in the dashboard. */
  const openTabs = (confirmed: boolean) =>
    saved?.loopId &&
    run(async () => {
      const scope = { kind: 'project' as const, projectId: saved.loopId! };
      if (!confirmed) {
        const plan = await request({ type: 'loopTabsPreview', scope });
        if (!plan.ok || plan.requiresConfirmation) {
          setPendingTabs(plan);
          return;
        }
      }
      const r = await request({ type: 'loopTabsOpen', scope, ...(confirmed && { confirmed: true }) });
      setPendingTabs(null);
      log({ key: 'tabs', ok: r.executed, text: `Session tabs: ${openResultText(r)}` });
      await loadGate(saved.loopId!);
    });

  const startResearch = () =>
    saved?.loopId &&
    gate &&
    run(async () => {
      if (!window.confirm('Start the research loop now? Prompts will be sent to the configured conversations.')) return;
      const ack = await request({ type: 'loopCommand', command: { projectId: saved.loopId!, action: 'start', expectedStatus: gate.status } });
      log({ key: 'start', ok: true, text: `Research started (${ack.before} → ${ack.after}).` });
      await loadGate(saved.loopId!);
    });

  /* ------------------------------ render ------------------------------ */

  const candidates = loops.filter((l) => !l.orchestration && !['completed', 'stopped', 'failed'].includes(l.status) && !!draft.coordinatorUrl && sameConversation(l.config.coordinatorUrl, draft.coordinatorUrl));

  return (
    <Card
      title="Set up a project"
      actions={
        <Button size="sm" onClick={onClose}>
          Close
        </Button>
      }
    >
      <nav aria-label="Setup steps">
        <ol className="wizard-steps">
          {STEPS.map((name, i) => (
            <li key={name}>
              <button type="button" className={`wizard-step ${i === step ? 'current' : ''}`} aria-current={i === step ? 'step' : undefined} disabled={busy || i === 5 || saved !== null} onClick={() => go(i as Step)}>
                {i + 1}. {name}
              </button>
            </li>
          ))}
        </ol>
      </nav>
      <h3 ref={heading} tabIndex={-1} data-testid="wizard-step-title">
        Step {step + 1} of {STEPS.length}: {STEPS[step]}
      </h3>

      {step === 0 && (
        <div className="stack" data-testid="wizard-project">
          <div className="row gap">
            <Button size="sm" variant={draft.projectId ? 'secondary' : 'primary'} onClick={() => start(newProjectDraft())}>
              New project
            </Button>
            {projects.length > 0 && (
              <Select aria-label="Edit an existing project" value={draft.projectId ?? ''} onChange={(e) => {
                const p = projects.find((x) => x.id === e.target.value);
                if (p) start(draftFromProject(p));
              }}>
                <option value="">Edit an existing project…</option>
                {projects.filter((p) => !p.archived).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            )}
          </div>
          {draft.projectId && <p className="muted small">Editing a saved project: changes are previewed as a roster diff before saving.</p>}
          <LabelledInput label="Project name" value={draft.name} onChange={(v) => change({ name: v })} problem={showEmpty && !draft.name.trim() ? 'Give the project a name.' : undefined} />
          <LabelledInput label="Description" value={draft.description} onChange={(v) => change({ description: v })} multiline />
        </div>
      )}

      {step === 1 && (
        <WizardLinksStep
          draft={draft}
          problems={lp}
          paste={paste}
          pasteNotes={pasteNotes}
          onCoordinator={(v) => change({ coordinatorUrl: v })}
          onRow={changeRow}
          onAdd={(provider: ResearcherProvider) => change({ rows: [...draft.rows, newRow(provider, draft.rows)] })}
          onRemove={(i) => change({ rows: draft.rows.filter((_, j) => j !== i) })}
          onPaste={setPaste}
          onAssignPaste={() => {
            const split = splitPasteMany(paste);
            const applied = applyPasteMany(draft, split);
            change({ coordinatorUrl: applied.draft.coordinatorUrl, rows: applied.draft.rows });
            setPasteNotes([
              `${applied.coordinatorSet ? 'Coordinator set. ' : ''}${applied.filled} row(s) filled, ${applied.added} row(s) added.`,
              ...applied.notes,
              ...split.rejected.map((r) => (r.line ? `Line ${r.line}: ${r.reason}` : r.reason)),
            ]);
            if (!split.rejected.length) setPaste('');
          }}
        />
      )}

      {step === 2 && <PromptStep library={library} projectId={draft.projectId} choice={prompt} problems={promptProblems} onChoice={(c) => { setPrompt(c); touched(); }} onProblems={setPromptProblems} />}

      {step === 3 && (
        <WizardMappingStep
          mapping={mapping}
          problems={mp}
          required={linking}
          check={sheetCheck}
          onChange={(patch) => {
            setMapping((m) => ({ ...m, ...patch }));
            if (patch.registerSpreadsheet !== undefined) setSheetCheck({ state: 'idle' });
            touched();
          }}
          onCheck={() => {
            const id = spreadsheetIdFrom(mapping.registerSpreadsheet);
            if (!id) return;
            setSheetCheck({ state: 'checking', text: 'Checking…' });
            // Read-only metadata (title and sheet names) through the existing Sheets route; nothing is written.
            request({ type: 'sheetsOpen', url: `https://docs.google.com/spreadsheets/d/${id}/edit` })
              .then((info) => {
                const names = info.sheets.map((s) => s.title);
                const sheet = mapping.registerSheet.trim();
                const found = !sheet || names.includes(sheet);
                setSheetCheck({ state: found ? 'ok' : 'error', sheets: names, text: `Readable: "${info.title}". ${sheet ? (found ? `Sheet "${sheet}" found.` : `No sheet named "${sheet}"; choose one below.`) : 'Choose the register sheet below.'}` });
              })
              .catch((e: unknown) => setSheetCheck({ state: 'error', text: `Could not read the spreadsheet: ${errText(e)}` }));
          }}
        />
      )}

      {step === 4 && (
        <div className="stack" data-testid="wizard-review">
          <ReviewSummary draft={draft} mapping={mapping} prompt={prompt} library={library} />
          {linkedLoop ? (
            <p className="small" data-testid="wizard-link-current">
              Linked to research loop &quot;{linkedLoop.config.projectName}&quot;. Saving keeps the link.
            </p>
          ) : (
            <fieldset className="stack small">
              <legend>Research loop</legend>
              <label>
                <input type="radio" name="wizard-link" checked={link.mode === 'new'} onChange={() => { setLink({ mode: 'new' }); touched(); }} /> Create a research loop for this project and link it (one wave at a time)
              </label>
              <label>
                <input type="radio" name="wizard-link" checked={link.mode === 'existing'} disabled={!candidates.length} onChange={() => { setLink({ mode: 'existing', loopId: candidates[0]!.id }); touched(); }} /> Link an existing research loop with the same coordinator
                {!candidates.length && <span className="muted"> (none)</span>}
              </label>
              {link.mode === 'existing' && (
                <Select aria-label="Research loop to link" value={link.loopId} onChange={(e) => { setLink({ mode: 'existing', loopId: e.target.value }); touched(); }}>
                  {candidates.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.config.projectName}
                    </option>
                  ))}
                </Select>
              )}
              <label>
                <input type="radio" name="wizard-link" checked={link.mode === 'none'} onChange={() => { setLink({ mode: 'none' }); touched(); }} /> Save the researcher pool only
              </label>
            </fieldset>
          )}
          {linkBlocker && (
            <div className="error-text small" role="alert" data-testid="wizard-link-blocker">
              {linkBlocker}
            </div>
          )}
          <div className="row gap">
            <Button onClick={() => void doReview()} disabled={busy || !!linkBlocker}>
              Check everything
            </Button>
          </div>
          {review && (
            <>
              <h4>Roster changes</h4>
              <PreviewView preview={review.preview} confirm={confirm} onConfirm={setConfirm} />
              <h4>Session tabs</h4>
              {link.mode === 'none' && !linkedLoop ? <p className="muted small">No research loop is linked, so no tabs open.</p> : <WizardTabPreview preview={review.tabs} />}
            </>
          )}
        </div>
      )}

      {step === 5 && (
        <div className="stack" data-testid="wizard-finish">
          <WizardFinishLog lines={lines} />
          {saved?.loopId && tabs && (
            <div className="small" data-testid="wizard-tabs-state">
              {tabs.open} of {tabs.total} session tabs open.
              {tabs.notice && !pendingTabs && (
                <div className="pending" data-testid="wizard-tabs-notice">
                  {tabs.notice.trigger === 'restore' ? 'After the browser restarted: ' : 'After the save: '}
                  {tabs.notice.text}
                </div>
              )}
            </div>
          )}
          {saved?.loopId && pendingTabs && (
            <div className="confirm-box" data-testid="wizard-tabs-confirm">
              <div className="strong">{pendingTabs.ok ? `${pendingTabs.newTabs} new tabs will be opened` : 'These sessions cannot be opened'}</div>
              {!pendingTabs.ok && <div className="banner-danger small">{pendingTabs.reason}</div>}
              <TabPlanTable rows={pendingTabs.preview} />
              <div className="row end">
                <Button size="sm" variant="ghost" onClick={() => setPendingTabs(null)}>
                  Cancel
                </Button>
                {pendingTabs.ok && (
                  <Button size="sm" variant="primary" disabled={busy} onClick={() => void openTabs(true)}>
                    Open {pendingTabs.newTabs} tabs
                  </Button>
                )}
              </div>
            </div>
          )}
          {saved?.loopId && !pendingTabs && (
            <div className="row gap">
              <Button size="sm" disabled={busy} onClick={() => void openTabs(false)}>
                Open sessions
              </Button>
            </div>
          )}
          {saved?.loopId && gate && <WizardStartGate gate={gate.gate} offer={gate.offer} busy={busy} onStart={() => void startResearch()} onRefresh={() => void run(() => loadGate(saved.loopId!))} />}
          {saved && (
            <div className="row gap">
              <Button size="sm" variant="primary" onClick={() => onDone(saved.loopId)}>
                {saved.loopId ? 'Open the loop dashboard' : 'Done'}
              </Button>
            </div>
          )}
        </div>
      )}

      {problems.length > 0 && (
        <ul className="error-text small" role="alert" data-testid="wizard-problems">
          {problems.map((p, i) => (
            <li key={i}>{p}</li>
          ))}
        </ul>
      )}

      {step === 4 && review?.preview.warnings?.map((w) => (
        <div key={w} className="warning-text small" role="note" data-testid="wizard-capacity-warning">
          {w}
        </div>
      ))}
      {step < 5 && (
        <div className="row gap">
          <Button disabled={busy || step === 0} onClick={() => go((step - 1) as Step)}>
            Back
          </Button>
          {step < 4 ? (
            <Button variant="primary" disabled={busy} onClick={() => go((step + 1) as Step)}>
              Next
            </Button>
          ) : (
            <Button variant="primary" disabled={busy || !review || !!linkBlocker || (review.preview.destructive.length > 0 && !confirm)} onClick={() => void save()}>
              Save
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}

function allVersions(lib: PromptLibraryView | null): PromptVersion[] {
  return lib ? [...lib.global.versions, ...(lib.project?.versions ?? [])] : [];
}

/** Which prompt a coordinator of this project is briefed with today (project override, else global, else built-in). */
function effectivePrompt(lib: PromptLibraryView): { label: string; version?: PromptVersion } {
  const pick = (id: string | undefined) => allVersions(lib).find((v) => v.id === id);
  const project = pick(lib.project?.activeVersionId);
  if (project) return { label: `Project override v${project.version}`, version: project };
  const global = pick(lib.global.activeVersionId);
  if (global) return { label: `Global v${global.version}`, version: global };
  return { label: 'Built-in default template' };
}

function PromptStep({ library, projectId, choice, problems, onChoice, onProblems }: { library: PromptLibraryView | null; projectId: string | undefined; choice: PromptChoice; problems: string[]; onChoice: (c: PromptChoice) => void; onProblems: (p: string[]) => void }) {
  const latest = useRef(0);
  if (!library) return <div className="muted">Loading the master prompt library…</div>;
  const versions = allVersions(library);
  const eff = effectivePrompt(library);
  const overrideActive = !!library.project?.activeVersionId;
  const selected = choice.mode === 'version' ? versions.find((v) => v.id === choice.versionId) : undefined;
  const shown = choice.mode === 'new' ? undefined : (selected ?? eff.version);
  const validate = (template: string) => {
    // Only the answer for the latest text counts.
    const n = ++latest.current;
    request({ type: 'orchPromptValidate', template })
      .then((p) => n === latest.current && onProblems(p))
      .catch((e: unknown) => n === latest.current && onProblems([errText(e)]));
  };
  return (
    <div className="stack small" data-testid="wizard-prompt">
      <div>
        Used today: <span className="strong" data-testid="wizard-prompt-effective">{eff.label}</span>
        {eff.version && <code> {short(eff.version.digest)}</code>}
      </div>
      <fieldset className="stack">
        <legend>Master prompt for this project</legend>
        <label>
          <input type="radio" name="wizard-prompt" checked={choice.mode === 'inherit'} onChange={() => onChoice({ mode: 'inherit' })} /> {overrideActive ? 'Keep the active project override' : 'Use the global master prompt (it follows later global changes)'}
        </label>
        <label>
          <input type="radio" name="wizard-prompt" checked={choice.mode === 'version'} disabled={!versions.length} onChange={() => onChoice({ mode: 'version', versionId: versions.at(-1)!.id })} /> Pin this project to a specific version
          {!versions.length && <span className="muted"> (no versions yet)</span>}
        </label>
        {choice.mode === 'version' && (
          <Select aria-label="Master prompt version" value={choice.versionId} onChange={(e) => onChoice({ mode: 'version', versionId: e.target.value })}>
            {versions.map((v) => (
              <option key={v.id} value={v.id}>
                {v.scope === 'global' ? 'Global' : 'Project'} v{v.version} · {short(v.digest)}
                {v.id === library.global.activeVersionId || v.id === library.project?.activeVersionId ? ' (active)' : ''}
              </option>
            ))}
          </Select>
        )}
        <label>
          <input
            type="radio"
            name="wizard-prompt"
            checked={choice.mode === 'new'}
            onChange={() => {
              const base = eff.version;
              const template = base?.template ?? library.defaultTemplate;
              onChoice({ mode: 'new', baseVersionId: base?.id ?? null, template, note: '' });
              validate(template);
            }}
          />{' '}
          Write a project override
        </label>
      </fieldset>
      {choice.mode === 'version' && selected && selected.scope === 'global' && <div className="muted">Saving creates a project override with this version&apos;s text and activates it; the global prompt does not change.</div>}
      {choice.mode === 'version' && selected && selected.scope !== 'global' && !projectId && <div className="muted">This version belongs to another scope.</div>}
      {shown && (
        <details data-testid="wizard-prompt-preview">
          <summary>
            Preview {shown.scope === 'global' ? 'global' : 'project'} v{shown.version} · digest <code>{short(shown.digest)}</code>
          </summary>
          <pre className="mono small">{shown.template.slice(0, 600)}{shown.template.length > 600 ? '…' : ''}</pre>
        </details>
      )}
      {choice.mode === 'new' && (
        <>
          <TextArea
            rows={10}
            aria-label="Project master prompt"
            aria-invalid={problems.length ? true : undefined}
            aria-describedby={problems.length ? 'wizard-prompt-problems' : undefined}
            value={choice.template}
            onChange={(e) => {
              onChoice({ ...choice, template: e.target.value });
              validate(e.target.value);
            }}
          />
          <LabelledInput label="Note (optional)" value={choice.note} onChange={(v) => onChoice({ ...choice, note: v })} />
          <div className="muted">Required placeholders: {library.placeholders.filter((p) => p.required).map((p) => `{{${p.name}}}`).join(', ')}. Saved as a new immutable version and activated for this project only.</div>
          {problems.length > 0 && (
            <ul id="wizard-prompt-problems" className="error-text" role="alert">
              {problems.map((p, i) => (
                <li key={i}>{p}</li>
              ))}
            </ul>
          )}
        </>
      )}
      {library.pins.length > 0 && <div className="muted">{library.pins.length} coordinator generation(s) are pinned to a version; pinned generations keep their version whatever you choose here.</div>}
    </div>
  );
}

function ReviewSummary({ draft, mapping, prompt, library }: { draft: ProjectDraft; mapping: Mapping; prompt: PromptChoice; library: PromptLibraryView | null }) {
  const on = draft.rows.filter((r) => r.enabled);
  const promptText = prompt.mode === 'inherit' ? (library ? effectivePrompt(library).label : 'The active version') : prompt.mode === 'new' ? 'A new project override' : (() => {
    const v = allVersions(library).find((x) => x.id === prompt.versionId);
    return v ? `${v.scope === 'global' ? 'Global' : 'Project'} v${v.version} (${short(v.digest)}), pinned for this project` : 'A chosen version';
  })();
  return (
    <dl className="facts" data-testid="wizard-summary">
      <dt>Project</dt>
      <dd>{draft.name || '—'}</dd>
      <dt>Sessions</dt>
      <dd data-testid="wizard-summary-sessions">
        1 coordinator + {on.filter((r) => r.provider === 'perplexity').length} Perplexity + {on.filter((r) => r.provider === 'gemini').length} Gemini = {1 + on.length}
        {draft.rows.length > on.length && <Badge> {draft.rows.length - on.length} disabled</Badge>}
      </dd>
      <dt>Master prompt</dt>
      <dd>{promptText}</dd>
      <dt>Drive folder</dt>
      <dd>{mapping.driveFolder.trim() ? 'Set' : 'Not set'}</dd>
      <dt>Master register</dt>
      <dd>{mapping.registerSpreadsheet.trim() ? `Set (sheet "${mapping.registerSheet}", cells ${mapping.registerCells.toUpperCase()})` : 'Not set'}</dd>
    </dl>
  );
}
