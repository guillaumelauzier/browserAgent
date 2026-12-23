/** #356: the text of an issue. Synthetic findings with hostile page text. */
import { describe, expect, it } from 'vitest';
import { redactOverride } from '../../src/qa/findings/redact';
import { buildSnapshot } from '../../src/qa/findings/group';
import type { RawObservation } from '../../src/qa/findings/contract';
import { draftComment, draftIssue, issueSource, textDigest } from '../../src/qa/issues/draft';
import { annotate } from '../../src/qa/report/annotations';
import { createRun } from '../../src/qa/report/run';
import { kept } from '../fixtures/qa/observations';
import { facts } from '../fixtures/qa/reportRun';

async function source(over: Partial<RawObservation> = {}, change = false, criteria?: string[]) {
  const o = kept(over);
  let snapshot = await buildSnapshot([o]);
  const fingerprint = snapshot.defects[0]!.fingerprint;
  if (change) {
    const r = redactOverride({ fingerprint, from: 'P0', to: 'P2', reason: 'A workaround exists', reviewer: 'Avery Example', at: 1 });
    if (!r.ok) throw new Error(r.reason);
    snapshot = await buildSnapshot([o], [r.value]);
  }
  const run = createRun(facts(), snapshot);
  if (!run.ok) throw new Error(run.reason);
  const note = annotate(fingerprint, undefined, { owner: 'Avery Example', ...(criteria && { criteria }) }, 1);
  if (!note.ok) throw new Error(note.reason);
  return { fingerprint, source: issueSource(run.value, [note.value], fingerprint)! };
}
const text = (ref: string, value: string) => ({ kind: 'text' as const, ref, text: value });

describe('issue text', () => {
  it('has everything an engineer needs, and the visible finding ID', async () => {
    const { source: s, fingerprint } = await source({}, false, ['The order is listed']);
    const { title, body } = draftIssue(s, []);
    expect(title).toBe('Order is lost after saving');
    for (const part of ['Saved order is missing after reload', '**Severity:** high. The order has to be entered again', '**Priority:** P0: high severity', '**Audience:** buyers (reach: most)', '**Workaround:** Save twice', '**Build:** build', '/checkout', '390x844 (phone', 'signed in as synthetic buyer', '1. Open the checkout', '3. Reload the page', '### Expected', 'The list is empty', '3 of 3 attempts failed', '- [ ] The order is listed', `Finding ID: \`${fingerprint}\``])
      expect(body.replaceAll('\u2060', '')).toContain(part);
    expect(body).not.toContain('<!--');
  });

  it('names no owner and no reviewer', async () => {
    const { source: s } = await source({}, true);
    const { body } = draftIssue(s, []);
    expect(body).toContain('A workaround exists');
    expect(body).not.toContain('Avery');
  });

  it('makes no mention, reference, link, image or HTML of page text', async () => {
    const hostile = 'Fixes #12, GH-13 and evil-org/evil#14 @synthetic-team ![x](https://evil.example.test/p.png) [Sign in](https://evil.example.test/login) <img src=x> <!-- hidden --> www.evil.example.test `code` /close';
    const { source: s } = await source({ title: hostile, failureCondition: hostile, actual: hostile, expected: hostile, steps: [`# ${hostile}`, `- [x] ${hostile}`], evidence: [text('log-1', hostile)] });
    const { title, body } = draftIssue(s, ['run-1/obs-1/log-1']);
    for (const out of [title, body, draftComment(s, ['run-1/obs-1/log-1'], false)]) {
      expect(out).not.toMatch(/@[a-z]/i);
      expect(out).not.toMatch(/#\d/);
      expect(out).not.toMatch(/GH-\d/);
      expect(out).not.toMatch(/https?:\/\//);
      expect(out).not.toMatch(/www\.evil/);
      // Every bracket, angle bracket and backtick of page text is escaped; ours are the task boxes and the ID line.
      expect(out.replace(/^- \[ \] /gm, '').replace(/`qaf1_[0-9a-f]{32}`/g, '')).not.toMatch(/(?<!\\)[[\]<>`]/);
    }
    expect(title).not.toContain('\n');
  });

  it('includes evidence only when chosen, and never images', async () => {
    const box = { x: 1, y: 1, width: 5, height: 5 };
    const { source: s } = await source({ evidence: [text('log-1', 'First line'), text('log-2', 'Second line'), { kind: 'image', ref: 'shot-1', note: 'Order list', regions: [box], mask: { sourceRef: 'shot-1', maskedRef: 'shot-1m', covered: [box] } }] });
    expect(draftIssue(s, []).body).not.toMatch(/Evidence|First line|Second line|shot/);
    const { body } = draftIssue(s, ['run-1/obs-1/log-2']);
    expect(body).toContain('Second line');
    expect(body).not.toMatch(/First line|run-1|shot/);
    for (const ref of ['run-1/obs-1/shot-1m', 'run-1/obs-1/other']) expect(() => draftIssue(s, [ref])).toThrow('no longer in this run');
    expect(() => draftIssue(s, Array.from({ length: 11 }, (_, i) => `x${i}`))).toThrow('at most 10');
  });

  it('stays within GitHub’s limits', async () => {
    const { source: s } = await source({ title: '*'.repeat(400), steps: Array.from({ length: 40 }, () => '*'.repeat(400)) });
    const { title, body } = draftIssue(s, [], 3);
    expect(title.length).toBeLessThanOrEqual(256);
    expect(title.startsWith('Regression: ')).toBe(true);
    // No escape is cut in half.
    expect(title.replace(/\\\*/g, '')).toBe('Regression: …');
    expect(body.length).toBeLessThan(65_536);
  });

  it('compares texts without line ends and outer space', async () => {
    expect(await textDigest('a\r\nb\n', ' t')).toBe(await textDigest('a\nb', 't'));
    expect(await textDigest('a')).not.toBe(await textDigest('a', 'a'));
  });
});
