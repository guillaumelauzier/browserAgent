/** Provider confirmation card (Milestone 03, #33): off by default, warning shown, held review rendered. Synthetic only. */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { decideConfirmation, approvedOperation } from '../../src/research/loop/confirmationPolicy';
import type { LoopProject } from '../../src/research/loop/types';
import { ProviderConfirmationCard } from '../../src/ui/components/loop/ProviderConfirmationCard';

const act = async () => undefined;
const project = (over: Partial<LoopProject> = {}) => ({ id: 'prj-ui', ...over }) as unknown as LoopProject;

describe('ProviderConfirmationCard', () => {
  it('is off by default and always shows the warning', () => {
    const html = renderToStaticMarkup(<ProviderConfirmationCard project={project()} busy={false} act={act} />);
    expect(html).toMatch(/Answer &quot;yes&quot; automatically to exact matches/);
    expect(html).not.toMatch(/checked=""/);
    expect(html).toMatch(/data-testid="provider-confirmations-warning"/);
  });

  it('shows the opt-in as on, and a held confirmation with its parsed operation and mismatches', () => {
    const review = decideConfirmation({
      confirmation: { text: 'Shall I create the Google Sheet "SYN-9" in the folder "Other"? Research ID: SYN-9', options: ['Yes', 'No'], via: 'buttons' },
      platform: 'perplexity',
      policy: { mode: 'auto_exact', changedAt: 1 },
      approved: approvedOperation({ deliverables: ['Google Doc'], expectedFile: 'SYN-9-Report', driveFolderId: '1SyntheticFolderAbCdEf', researchId: 'SYN-9' }),
    }).review;
    const html = renderToStaticMarkup(
      <ProviderConfirmationCard project={project({ providerConfirmations: { mode: 'auto_exact', changedAt: 1 }, attentionHold: { at: 1, reason: 'x', sessions: [{ session: 'perplexity', kind: 'provider_confirmation', review }] } })} busy={false} act={act} />,
    );
    expect(html).toMatch(/checked=""/);
    expect(html).toMatch(/create a Google Sheet named &quot;SYN-9&quot;/);
    expect(html).toMatch(/data-testid="confirmation-check-file_type"/);
    expect(html).toMatch(/the assignment expects a Google Doc/);
    expect(html).toMatch(/differs/);
  });
});
