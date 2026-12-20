import { useEffect, useState } from 'react';
import { MAX_EXACT_MASTER_PROMPT, type ExactDispatchMode, type LoopConfigInput, type LoopProject, type LoopProtocolMode } from '../../../research/loop/types';
import { request } from '../../api/client';
import { Button, Card, Field, Input, Select, TextArea, Toggle } from '../primitives';
import { errText } from '../research/labels';

/** Creates a research loop or edits its configuration (Milestone 7). */
export function LoopConfigForm({ project, onDone, onCancel }: { project?: LoopProject; onDone: (p: LoopProject) => void; onCancel: () => void }) {
  const c = project?.config;
  const [name, setName] = useState(c?.projectName ?? '');
  const [description, setDescription] = useState(c?.description ?? '');
  const [coordinatorUrl, setCoordinatorUrl] = useState(c?.coordinatorUrl ?? '');
  const [pUrl, setPUrl] = useState(c?.agents.perplexity.url ?? '');
  const [pRole, setPRole] = useState(c?.agents.perplexity.role ?? '');
  const [pOn, setPOn] = useState(c?.agents.perplexity.enabled ?? true);
  const [gUrl, setGUrl] = useState(c?.agents.gemini.url ?? '');
  const [gRole, setGRole] = useState(c?.agents.gemini.role ?? '');
  const [gOn, setGOn] = useState(c?.agents.gemini.enabled ?? true);
  const [folder, setFolder] = useState(c?.driveFolderId ?? '');
  const [mode, setMode] = useState<'metadata' | 'content'>(c?.verification.mode ?? 'metadata');
  const [minChars, setMinChars] = useState(String(c?.verification.minChars ?? 200));
  const [pubWait, setPubWait] = useState(String(Math.round((c?.verification.publicationTimeoutMs ?? 30 * 60_000) / 60_000)));
  const [researchWait, setResearchWait] = useState(String(Math.round((c?.researchTimeoutMs ?? 90 * 60_000) / 60_000)));
  // Undefined: follow the local tab preference; a toggle here pins it for this project.
  const [autoOpen, setAutoOpen] = useState<boolean | undefined>(project?.autoOpenOnSave);
  const [autoOpenDefault, setAutoOpenDefault] = useState(false);
  useEffect(() => {
    request({ type: 'loopTabsPrefs' })
      .then((prefs) => setAutoOpenDefault(prefs.autoOpenOnSave))
      .catch(() => undefined);
  }, []);
  const [auto, setAuto] = useState(project?.autoContinue ?? true);
  // Exact mode is the default for new projects; a saved loop keeps its protocol (absent: structured).
  const [protocol, setProtocol] = useState<LoopProtocolMode>(project ? (c?.protocol ?? 'structured') : 'exact');
  const [dispatchMode, setDispatchMode] = useState<ExactDispatchMode>(c?.dispatchMode ?? 'sequential');
  const [masterPrompt, setMasterPrompt] = useState(c?.exactMasterPrompt ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    setError(null);
    const input: LoopConfigInput = {
      projectName: name,
      description,
      coordinatorUrl,
      perplexity: { url: pUrl, enabled: pOn, ...(pRole.trim() && { role: pRole }) },
      gemini: { url: gUrl, enabled: gOn, ...(gRole.trim() && { role: gRole }) },
      driveFolder: folder,
      verification: { mode, minChars: Number(minChars) || 200, publicationTimeoutMs: (Number(pubWait) || 30) * 60_000 },
      researchTimeoutMinutes: Number(researchWait) || 90,
      autoContinue: auto,
      protocol,
      ...(protocol === 'exact' && { dispatchMode, exactMasterPrompt: masterPrompt.trim() ? masterPrompt : null }),
      ...(autoOpen !== undefined && { autoOpenOnSave: autoOpen }),
    };
    try {
      onDone(project ? await request({ type: 'loopUpdate', id: project.id, input }) : await request({ type: 'loopCreate', input }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title={project ? 'Edit research loop' : 'New research loop'}>
      <div className="stack" data-testid="loop-form">
        <Field label="Project name">
          <Input value={name} onChange={(e) => setName(e.target.value)} aria-label="Project name" placeholder="DeFi Scoring" />
        </Field>
        <Field label="Description (optional)">
          <TextArea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} aria-label="Description" />
        </Field>
        <h3 className="section-title">ChatGPT coordinator</h3>
        <Field
          label="Coordinator protocol"
          hint={
            protocol === 'exact'
              ? 'Exact: ChatGPT writes the research prompts. Each prompt is typed into its researcher conversation exactly as written, and the coordinator only ever receives "Next".'
              : "Structured: the extension's own protocol (setup message, briefing, wrapped prompts and receipts)."
          }
        >
          <Select value={protocol} onChange={(e) => setProtocol(e.target.value as LoopProtocolMode)} aria-label="Coordinator protocol">
            <option value="exact">Exact (coordinator prompts verbatim)</option>
            <option value="structured">Structured (extension protocol)</option>
          </Select>
        </Field>
        {protocol === 'exact' && (
          <>
            <Field label="Dispatch mode" hint={DISPATCH_HINT[dispatchMode]}>
              <Select value={dispatchMode} onChange={(e) => setDispatchMode(e.target.value as ExactDispatchMode)} aria-label="Dispatch mode">
                <option value="sequential">Strict sequential (default)</option>
                <option value="prefetch">Prompt prefetch</option>
                <option value="rolling">Rolling per researcher</option>
              </Select>
            </Field>
            <Field label="Master prompt for a coordinator rollover (optional)" hint="Stored only on this computer. When you approve a coordinator rollover, this text is pasted into the new ChatGPT conversation exactly as written, and nothing else. Without it, a rollover pauses and asks you for it.">
              <TextArea rows={4} maxLength={MAX_EXACT_MASTER_PROMPT} value={masterPrompt} onChange={(e) => setMasterPrompt(e.target.value)} aria-label="Exact master prompt" />
            </Field>
          </>
        )}
        <Field label="Coordinator conversation URL" hint="An existing conversation (https://chatgpt.com/c/… or a project conversation). A new chat is never created.">
          <Input value={coordinatorUrl} onChange={(e) => setCoordinatorUrl(e.target.value)} aria-label="Coordinator URL" placeholder="https://chatgpt.com/c/…" />
        </Field>
        <h3 className="section-title">Research agents</h3>
        <p className="muted small">Leave a URL empty to let the coordinator provide it during initialisation; you confirm it before it is used. A URL you enter always wins.</p>
        <Toggle checked={pOn} onChange={setPOn} label="Perplexity" />
        {pOn && (
          <div className="grid-2">
            <Field label="Perplexity conversation URL">
              <Input value={pUrl} onChange={(e) => setPUrl(e.target.value)} aria-label="Perplexity URL" placeholder="https://www.perplexity.ai/search/…" />
            </Field>
            <Field label="Role">
              <Input value={pRole} onChange={(e) => setPRole(e.target.value)} aria-label="Perplexity role" placeholder="Web research with sources" />
            </Field>
          </div>
        )}
        <Toggle checked={gOn} onChange={setGOn} label="Gemini" />
        {gOn && (
          <div className="grid-2">
            <Field label="Gemini conversation URL">
              <Input value={gUrl} onChange={(e) => setGUrl(e.target.value)} aria-label="Gemini URL" placeholder="https://gemini.google.com/app/…" />
            </Field>
            <Field label="Role">
              <Input value={gRole} onChange={(e) => setGRole(e.target.value)} aria-label="Gemini role" placeholder="Analysis and synthesis" />
            </Field>
          </div>
        )}
        <h3 className="section-title">Google Drive</h3>
        <Field label="Destination folder" hint="Folder link or id where the agents publish. Leave empty to take it from the coordinator.">
          <Input value={folder} onChange={(e) => setFolder(e.target.value)} aria-label="Drive folder" placeholder="https://drive.google.com/drive/folders/…" />
        </Field>
        <div className="grid-2">
          <Field label="Publication check" hint={mode === 'content' ? 'Reads the document text (drive.readonly).' : 'Name, folder, date and size (drive.metadata.readonly).'}>
            <Select value={mode} onChange={(e) => setMode(e.target.value as 'metadata' | 'content')} aria-label="Verification mode">
              <option value="metadata">Metadata</option>
              <option value="content">Metadata and text</option>
            </Select>
          </Field>
          {mode === 'content' && (
            <Field label="Minimum characters">
              <Input inputMode="numeric" value={minChars} onChange={(e) => setMinChars(e.target.value)} aria-label="Minimum characters" />
            </Field>
          )}
          <Field label="Wait for publication (min)">
            <Input inputMode="numeric" value={pubWait} onChange={(e) => setPubWait(e.target.value)} aria-label="Publication wait" />
          </Field>
          <Field label="Research time limit (min)">
            <Input inputMode="numeric" value={researchWait} onChange={(e) => setResearchWait(e.target.value)} aria-label="Research time limit" />
          </Field>
        </div>
        <Toggle checked={autoOpen ?? autoOpenDefault} onChange={setAutoOpen} label="Open configured conversations on save" description="Opens existing sessions in tabs; does not send messages or start research." />
        <Toggle checked={auto} onChange={setAuto} label="Continue automatically" description='After both documents are verified, send "Next" without asking. Off: you click "Request Next" for each round.' />
        {error && <div className="banner-danger small" role="alert">{error}</div>}
        <div className="row end">
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void save()}>
            {project ? 'Save' : 'Create'}
          </Button>
        </div>
      </div>
    </Card>
  );
}

/** What each exact-mode dispatch mode does (shown under the selector). */
const DISPATCH_HINT: Record<ExactDispatchMode, string> = {
  sequential: 'Prompts are typed one after another, in order; "Next" is sent only after every document of the wave is verified in Drive (and the register checked).',
  prefetch: 'Opt-in. As strict sequential, but "Next" is sent to the coordinator early, once every prompt of the wave is typed and confirmed (still exactly "Next", once per wave). The next prompts are held locally: nothing from them is dispatched until the current wave is verified in Drive (and the register checked), and "Next" is not typed again.',
  rolling: 'Each researcher conversation moves on its own: one that cannot take its prompt yet (paused, busy) does not hold the others, and a researcher gets its next prompt once its own previous document is verified. Still one Send at a time, and "Next" only after the whole wave is verified.',
};
