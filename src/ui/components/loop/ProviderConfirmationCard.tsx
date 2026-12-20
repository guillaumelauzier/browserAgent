import { useEffect, useState } from 'react';
import type { ConfirmationReview } from '../../../research/loop/confirmationPolicy';
import type { LoopProject } from '../../../research/loop/types';
import type { UiRequest } from '../../../shared/types/messages';
import { Badge, Button, Card, Input, Toggle } from '../primitives';

const FIELD_LABEL: Record<string, string> = {
  policy: 'Policy',
  provider: 'Provider',
  assignment: 'Assignment',
  operation: 'Operation',
  file_type: 'File type',
  filename: 'Filename',
  folder: 'Folder',
  research_id: 'Research ID',
  deliverables: 'Deliverables',
  answer_button: 'Answer button',
  repeat: 'Repeat',
};

/** The parsed operation of a held provider confirmation and how it compares with the approved assignment. */
export function ConfirmationReviewView({ review, who }: { review: ConfirmationReview; who: string }) {
  return (
    <div className="stack small" data-testid="confirmation-review">
      <div>
        <strong>{who}</strong> asks to: {review.summary}
      </div>
      <table className="usage-table">
        <tbody>
          {review.checks.map((c) => (
            <tr key={c.field} data-testid={`confirmation-check-${c.field}`}>
              <td>{FIELD_LABEL[c.field] ?? c.field}</td>
              <td>
                <Badge tone={c.ok ? 'success' : 'warning'}>{c.ok ? 'match' : 'differs'}</Badge>
              </td>
              <td>{c.detail}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Provider confirmations (Milestone 03, #33): what a held confirmation asks,
 * and the project's local policy. Default: every confirmation waits for the
 * owner. The opt-in answers "yes" once, only for an exact match.
 */
export function ProviderConfirmationCard({ project, busy, act }: { project: LoopProject; busy: boolean; act: (req: UiRequest, confirmText?: string) => Promise<void> }) {
  const mode = project.providerConfirmations?.mode ?? 'ask';
  const [folderName, setFolderName] = useState(project.providerConfirmations?.folderName ?? '');
  useEffect(() => setFolderName(project.providerConfirmations?.folderName ?? ''), [project.providerConfirmations?.folderName]);
  const held = (project.attentionHold?.sessions ?? []).filter((s) => s.kind === 'provider_confirmation' && s.review);
  const set = (next: 'ask' | 'auto_exact', confirmText?: string) =>
    act({ type: 'loopConfirmationPolicy', id: project.id, mode: next, expectedMode: mode, ...(folderName.trim() && { folderName: folderName.trim() }) }, confirmText);
  return (
    <Card title="Provider confirmations">
      <div className="stack small" data-testid="provider-confirmations">
        {held.map((s) => (
          <ConfirmationReviewView key={`${s.session}:${s.researcherId ?? ''}`} review={s.review!} who={s.researcherId ? `Researcher ${s.researcherId}` : s.session} />
        ))}
        <Toggle
          checked={mode === 'auto_exact'}
          label='Answer "yes" automatically to exact matches (Perplexity)'
          description="Off by default: every confirmation waits for you."
          onChange={(on) =>
            void set(
              on ? 'auto_exact' : 'ask',
              on
                ? 'Turn on automatic answers? The extension will press "Yes" ONCE per assignment, only when Perplexity asks to create exactly one Google Doc or Sheet whose type, filename, folder and research ID all match the approved assignment. Anything else (another name, folder or type, delete, share, move, payment, a repeated request) still waits for you. This setting is stored on this device only.'
                : undefined,
            )
          }
        />
        <div className="pending" role="note" data-testid="provider-confirmations-warning">
          Warning: with this on, the extension answers a provider on your behalf. It never answers anything destructive, outward-facing or ambiguous, and never twice for the same assignment, but you remain responsible for what the provider then does in your account.
        </div>
        <div className="row">
          <Input aria-label="Drive folder name as the provider shows it (optional)" placeholder="Folder name as the provider shows it (optional)" value={folderName} maxLength={200} onChange={(e) => setFolderName(e.target.value)} />
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void set(mode)}>
            Save folder name
          </Button>
        </div>
      </div>
    </Card>
  );
}
