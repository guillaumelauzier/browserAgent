/** Synthetic connections exports (#358). Fictional names, example.test only. */
import { Blob } from 'node:buffer';
import type { ExportFile } from '../../src/crm/connections/exportFile';

export const HEADER = 'First Name,Last Name,URL,Email Address,Company,Position,Connected On';
export const NOTES = 'Notes:\n"When exporting your connection data, you may notice that some of the email addresses are missing, for example ""hidden"" ones."\n\n';

/** A file whose stream yields pieces of `chunk` bytes, wherever they fall. */
export function exportFile(text: string | Uint8Array, opts: { chunk?: number; name?: string; lastModified?: number } = {}): ExportFile {
  const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text;
  const chunk = opts.chunk ?? 65_536;
  return {
    name: opts.name ?? 'Connections.csv',
    lastModified: opts.lastModified ?? Date.UTC(2026, 10, 30, 12),
    slice: (a, b) => new Blob([bytes.slice(a, b)]),
    stream: () => {
      let at = 0;
      return new ReadableStream<Uint8Array>({
        pull(c) {
          if (at >= bytes.length) return c.close();
          c.enqueue(bytes.slice(at, (at += chunk)));
        },
      });
    },
  };
}

export const person = (i: number) => `Person${i},Synthetic,https://www.linkedin.com/in/synthetic-person-${i},${i % 3 ? '' : `person${i}@example.test`},Example Company ${i % 50},Engineer,01 Dec 2026`;
