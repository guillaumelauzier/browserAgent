import { useEffect, useState } from 'react';
import type { ExecutionMode } from '../../shared/types/settings';
import { hostPermissions } from '../../security/permissions/HostPermissionManager';
import { useBackground } from '../hooks/useBackground';
import { Button, Card, Field, Input, TextArea, Toggle } from '../components/primitives';
import { ProviderSettings } from '../components/ProviderSettings';
import { PerformanceSettings } from '../components/PerformanceSettings';
import { GoogleSettings } from '../components/GoogleSettings';
import { ResearchSessions } from '../components/ResearchSessions';
import { ResearchSchedulingSettings } from '../components/ResearchSchedulingSettings';
import { MemorySettings } from '../components/MemorySettings';
import { ProjectSettings } from '../components/ProjectSettings';
import { HumanVerificationSettings } from '../components/HumanVerificationSettings';
import { DiagnosticsLink } from '../components/diagnostics/DiagnosticsLink';
import { BuildInfoCard } from '../components/BuildInfoCard';
import { DiagnosticsSettings } from '../components/DiagnosticsSettings';
import { LocalTaskInbox } from '../components/LocalTaskInbox';

const MODES: { id: ExecutionMode; title: string; desc: string }[] = [
  { id: 'assisted', title: 'Assisted', desc: 'The agent proposes every action and waits for your approval.' },
  { id: 'supervised', title: 'Supervised', desc: 'Routine actions run automatically; sensitive ones, and opening a site the task has not been on, need approval.' },
  { id: 'autonomous', title: 'Autonomous', desc: 'Runs permitted workflows within your domain rules. Sensitive actions still need approval.' },
];

const toList = (s: string) => s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);

function GrantedSites() {
  const [origins, setOrigins] = useState<string[]>([]);
  const load = () => void hostPermissions().listGranted().then(setOrigins);
  useEffect(load, []);
  if (!origins.length) return <div className="muted">No sites granted yet. Use the banner on a site to allow access.</div>;
  return (
    <ul className="granted">
      {origins.map((o) => (
        <li key={o}>
          <code>{o}</code>
          <Button size="sm" variant="ghost" onClick={() => void hostPermissions().revoke(o).then(load)}>
            Revoke
          </Button>
        </li>
      ))}
    </ul>
  );
}

export function SettingsPage() {
  const { settings, updateSettings } = useBackground();
  const [allow, setAllow] = useState('');
  const [block, setBlock] = useState('');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!settings) return;
    setAllow(settings.domainPolicy.allow.join('\n'));
    setBlock(settings.domainPolicy.block.join('\n'));
  }, [settings]);

  if (!settings) return <div className="page muted">Loading settings…</div>;

  const saveDomains = async () => {
    await updateSettings({ domainPolicy: { allow: toList(allow), block: toList(block) } });
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  };

  return (
    <div className="page">
      <Card title="Execution mode">
        <div className="mode-list" role="radiogroup" aria-label="Execution mode">
          {MODES.map((m) => (
            <label key={m.id} className={`mode ${settings.executionMode === m.id ? 'selected' : ''}`}>
              <input type="radio" name="mode" checked={settings.executionMode === m.id} onChange={() => void updateSettings({ executionMode: m.id })} />
              <span>
                <span className="mode-title">{m.title}</span>
                <span className="mode-desc">{m.desc}</span>
              </span>
            </label>
          ))}
        </div>
        <div className="muted small">Sending, submitting, purchasing and deleting always require approval, in every mode.</div>
      </Card>

      <Card title="Domain restrictions">
        <Toggle
          checked={settings.domainPolicy.mode === 'allowlist'}
          onChange={(v) => void updateSettings({ domainPolicy: { mode: v ? 'allowlist' : 'open' } })}
          label="Only allow listed domains"
          description="When on, the agent refuses to act on any domain not in the allowlist."
        />
        <div className="grid-2">
          <Field label="Allowlist" hint="One per line. example.com includes subdomains.">
            <TextArea rows={4} value={allow} onChange={(e) => setAllow(e.target.value)} aria-label="Allowlist" />
          </Field>
          <Field label="Blocklist" hint="Always wins over the allowlist.">
            <TextArea rows={4} value={block} onChange={(e) => setBlock(e.target.value)} aria-label="Blocklist" />
          </Field>
        </div>
        <div className="row end">
          {saved && <span className="muted">Saved</span>}
          <Button variant="primary" size="sm" onClick={() => void saveDomains()}>
            Save domains
          </Button>
        </div>
      </Card>

      <Card title="Site access">
        <GrantedSites />
      </Card>

      <Card title="Privacy">
        <Toggle
          checked={settings.privacy.allowExternalModelText}
          onChange={(v) => void updateSettings({ privacy: { allowExternalModelText: v } })}
          label="Send page text to the model provider"
          description="Required for the AI agent. Page content is sent only to the provider you configure."
        />
        <Toggle
          checked={settings.privacy.allowExternalModelScreenshots}
          onChange={(v) => void updateSettings({ privacy: { allowExternalModelScreenshots: v } })}
          label="Send screenshots to the model provider"
          description="Lets the agent look at the visible part of a page when the element list is not enough. It decides when, and each screenshot is logged. Password, one-time-code and payment fields, and embedded frames the agent could not read, are blacked out first. Screenshots are not stored. Needs a model that accepts images, and access to all sites (Chrome only captures tabs then)."
        />
        <Toggle
          checked={settings.privacy.allowLocalOcr === true}
          onChange={(v) => void updateSettings({ privacy: { allowLocalOcr: v } })}
          label="Read text on screenshots on this device (local OCR)"
          description="Lets the agent find text drawn in images or canvases (no element to click) with the OCR engine bundled in the extension. The screenshot is read on this device only: it is never sent to the model provider or anywhere else, and is not stored. Separate from sending screenshots. Sensitive fields are blacked out first; every click on a position still asks you. Needs access to all sites."
        />
        <div className="muted small">Passwords, cookies and session tokens are never read or stored. Typed text is not written to the audit log.</div>
      </Card>

      <ProjectSettings />
      <LocalTaskInbox />

      <ProviderSettings />
      <PerformanceSettings />
      <DiagnosticsSettings />

      <MemorySettings />
      <HumanVerificationSettings />

      <GoogleSettings />
      <ResearchSessions />
      <ResearchSchedulingSettings />
      <DiagnosticsLink />

      <Card title="Agent limits">
        <div className="grid-2">
          <Field label="Max actions per task" hint="The task pauses for you when reached.">
            <Input
              type="number"
              min={5}
              max={1000}
              defaultValue={settings.agent.maxActionsPerTask}
              onBlur={(e) => void updateSettings({ agent: { maxActionsPerTask: Number(e.target.value) } })}
              aria-label="Max actions per task"
            />
          </Field>
          <Field label="Max decisions per step" hint="Stops a step that is going in circles.">
            <Input
              type="number"
              min={3}
              max={100}
              defaultValue={settings.agent.maxDecisionsPerStep}
              onBlur={(e) => void updateSettings({ agent: { maxDecisionsPerStep: Number(e.target.value) } })}
              aria-label="Max decisions per step"
            />
          </Field>
          <Field label="Max model calls per task" hint="The task pauses for you when reached.">
            <Input
              type="number"
              min={10}
              max={2000}
              defaultValue={settings.agent.maxModelCallsPerTask}
              onBlur={(e) => void updateSettings({ agent: { maxModelCallsPerTask: Number(e.target.value) } })}
              aria-label="Max model calls per task"
            />
          </Field>
          <Field label="Browser action timeout (seconds)" hint="How long one page action (read, click, type) may take before it fails. Separate from the model timeouts.">
            <Input
              type="number"
              min={1}
              max={120}
              defaultValue={Math.round(settings.defaultActionTimeoutMs / 1000)}
              onBlur={(e) => void updateSettings({ defaultActionTimeoutMs: Math.round(Number(e.target.value) * 1000) })}
              aria-label="Browser action timeout"
            />
          </Field>
          <Field label="Max open tabs per task" hint="Tabs the agent opened and has not closed.">
            <Input
              type="number"
              min={1}
              max={20}
              defaultValue={settings.agent.maxTabsPerTask}
              onBlur={(e) => void updateSettings({ agent: { maxTabsPerTask: Number(e.target.value) } })}
              aria-label="Max open tabs per task"
            />
          </Field>
          <Field label="Max running minutes per task" hint="Time waiting for you is not counted.">
            <Input
              type="number"
              min={1}
              max={240}
              defaultValue={settings.agent.maxTaskMinutes}
              onBlur={(e) => void updateSettings({ agent: { maxTaskMinutes: Number(e.target.value) } })}
              aria-label="Max running minutes per task"
            />
          </Field>
        </div>
        <Toggle
          checked={settings.agent.delegation?.enabled === true}
          onChange={(v) => void updateSettings({ agent: { delegation: { enabled: v } } })}
          label="Delegate to helper agents (experimental)"
          description="Off by default. When on, a new task becomes a coordinator: it may read pages itself, but every page change goes to a helper task with narrower permissions, one tab and a fixed share of the task's limits (20 actions, 40 model calls, 10 minutes). Helpers follow the same site rules and approvals, and a writer helper's plan always waits for your approval. The task shows its helpers with their permissions, budgets and tab locks, and lets you stop any helper. Turning this off stops coordinators from delegating more work."
        />
      </Card>

      <BuildInfoCard />
    </div>
  );
}
