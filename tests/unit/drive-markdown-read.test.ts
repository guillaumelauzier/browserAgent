import { expect, it } from 'vitest';
import { DriveClient } from '../../src/integrations/google-drive/DriveClient';
import { createDriveReadPort } from '../../src/research/verification/drivePorts';

const DOC = 'application/vnd.google-apps.document';

it('asks for Markdown for a Google Doc only, and verification keeps reading plain text', async () => {
  const urls: URL[] = [];
  const fetchFn = (async (u: string | URL | Request) => {
    urls.push(new URL(String(u)));
    return new Response('[a](https://example.com/a)', { status: 200 });
  }) as typeof fetch;
  const auth = { getToken: async () => 'synthetic-token', invalidate: async () => undefined } as unknown as ConstructorParameters<typeof DriveClient>[0];
  const port = createDriveReadPort(new DriveClient(auth, fetchFn, { drive: 'https://drive.example.test/drive/v3', upload: 'https://drive.example.test/upload' }, { retries: 0 }));
  expect(await port.readMarkdown!({ id: 'SyntheticDoc0001', mimeType: DOC })).toBe('[a](https://example.com/a)');
  await port.readText({ id: 'SyntheticDoc0001', mimeType: DOC });
  await port.readMarkdown!({ id: 'SyntheticSheet001', mimeType: 'application/vnd.google-apps.spreadsheet' });
  await port.readMarkdown!({ id: 'SyntheticFile0001', mimeType: 'text/markdown' });
  expect(urls.map((u) => u.searchParams.get('mimeType') ?? u.searchParams.get('alt'))).toEqual(['text/markdown', 'text/plain', 'text/csv', 'media']);
});
