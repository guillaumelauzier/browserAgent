/** One entry point for all export formats (#355). */
import type { Annotation } from './annotations';
import { renderCsv } from './csv';
import { renderHtml } from './html';
import { renderJson } from './json';
import { renderMarkdown } from './markdown';
import type { QaRun } from './run';
import { buildReport, type ReportFilter } from './view';

export const FORMATS = ['markdown', 'html', 'json', 'csv'] as const;
export type ReportFormat = (typeof FORMATS)[number];

export interface ReportFile {
  name: string;
  type: string;
  text: string;
}

const FILES: Record<ReportFormat, { suffix: string; type: string }> = {
  markdown: { suffix: '.md', type: 'text/markdown' },
  html: { suffix: '.html', type: 'text/html' },
  json: { suffix: '.json', type: 'application/json' },
  csv: { suffix: '-retest.csv', type: 'text/csv' },
};

export function exportReport(run: QaRun, annotations: readonly Annotation[], filter: ReportFilter, format: ReportFormat): ReportFile {
  const { suffix, type } = FILES[format];
  const view = () => buildReport(run, annotations, filter);
  const text = format === 'json' ? renderJson(run, annotations, filter) : format === 'csv' ? renderCsv(view()) : format === 'html' ? renderHtml(view()) : renderMarkdown(view());
  return { name: `qa-report-${run.facts.id}${suffix}`, type, text };
}
