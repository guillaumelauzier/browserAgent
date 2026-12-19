import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ReportPartFile, ResearchArtifact } from '../../src/research/types';
import { PublishPanel } from '../../src/ui/components/research/PublishPanel';

const part = (n: number, state: ReportPartFile['state']): ReportPartFile => ({
  part: n,
  key: `k${n}`,
  fileId: `Synthetic0000Id000${n}`,
  fileName: n ? `Synthetic — Part ${n} of 2` : 'Synthetic — Index',
  url: `https://docs.google.com/document/d/Synthetic0000Id000${n}/edit`,
  bytes: 10,
  sha256: 'h',
  state,
});

describe('PublishPanel: split publications (#7)', () => {
  it('lists the parts, links only checked ones, and offers Retry while incomplete', () => {
    const artifact: ResearchArtifact = {
      id: 'a1',
      projectId: 'p1',
      kind: 'report',
      title: 'Synthetic',
      markdown: '# Synthetic',
      createdAt: 1,
      publications: [
        {
          target: 'drive',
          key: 'pub1',
          state: 'incomplete',
          account: 'me@example.com',
          fileName: 'Synthetic — Index',
          folder: 'app',
          format: 'doc',
          bytes: 20,
          startedAt: 1,
          error: 'Not delivered: Synthetic — Part 2 of 2: quota',
          split: { seriesKey: 's', of: 2, limit: { maxBytes: 4000, maxChars: 4000, margin: 0.1 }, reportSha256: 'h', parts: [part(1, 'verified'), part(2, 'failed')], index: part(0, 'pending'), attempts: 1 },
        },
      ],
    };
    const html = renderToStaticMarkup(<PublishPanel artifact={artifact} />);
    expect(html).toContain('Incomplete');
    expect(html).toContain('2 parts and an index');
    expect(html).toContain('href="https://docs.google.com/document/d/Synthetic0000Id0001/edit"');
    expect(html).not.toContain('Synthetic0000Id0002/edit');
    expect(html).toContain('Synthetic — Part 2 of 2 <span class="muted">· not published</span>');
    expect(html).toContain('>Retry</button>');
    expect(html).not.toContain('Check Google Drive');
    expect(html).not.toContain('Open in Google Drive');
  });
});
