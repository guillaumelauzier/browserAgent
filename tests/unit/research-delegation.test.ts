import { describe, expect, it } from 'vitest';
import { DEFAULT_DELEGATION_LIMITS, parseDelegation, type DelegationTarget } from '../../src/research/delegation';

const R: DelegationTarget[] = [
  { id: 'gem', name: 'Gemini researcher' },
  { id: 'ppx', name: 'Perplexity' },
];

const ok = (reply: string) => {
  const r = parseDelegation(reply, R);
  if (!r.ok) throw new Error(`expected ok, got: ${r.error}`);
  return r.delegation;
};
const err = (reply: string) => {
  const r = parseDelegation(reply, R);
  if (r.ok) throw new Error('expected an error');
  return r;
};

describe('parseDelegation', () => {
  it('accepts a bare JSON reply and resolves sessions by id or name', () => {
    const d = ok(JSON.stringify({ assignments: [{ session: 'gem', prompt: 'Find studies on X.' }, { session: 'perplexity', prompt: 'Find sources on Y.' }], done: false }));
    expect(d).toEqual({ assignments: [{ sessionId: 'gem', prompt: 'Find studies on X.' }, { sessionId: 'ppx', prompt: 'Find sources on Y.' }], done: false, warnings: [] });
  });

  it('finds the JSON in a fenced block surrounded by prose', () => {
    const reply = 'Here is my plan.\n\n```json\n{"assignments":[{"session":"Gemini researcher","prompt":"Summarise {the} debate."}],"done":false}\n```\nThanks!';
    expect(ok(reply).assignments).toEqual([{ sessionId: 'gem', prompt: 'Summarise {the} debate.' }]);
  });

  it('finds a bare object in prose, ignoring braces inside strings', () => {
    const reply = 'Plan: {"assignments":[{"session":"ppx","prompt":"Explain \\"}\\" and {x}"}]} — end';
    expect(ok(reply).assignments[0]!.prompt).toBe('Explain "}" and {x}');
  });

  it('rejects ambiguous replies with more than one delegation object', () => {
    const one = '{"assignments":[{"session":"gem","prompt":"A"}]}';
    const two = '{"assignments":[{"session":"ppx","prompt":"B"}]}';
    expect(err(`\`\`\`json\n${one}\n\`\`\`\nor\n\`\`\`json\n${two}\n\`\`\``).error).toMatch(/2 delegation objects/);
    expect(err(`${one} or ${two}`).error).toMatch(/2 delegation objects/);
  });

  it('rejects replies without delegation JSON', () => {
    expect(err('I think we should look at the history first.').error).toMatch(/no delegation JSON/);
    expect(err('{"plan": "something"}').error).toMatch(/no delegation JSON/);
    expect(err('   ').error).toMatch(/empty/);
  });

  it('drops assignments to sessions outside the project, including the coordinator', () => {
    const r = parseDelegation(JSON.stringify({ assignments: [{ session: 'coordinator', prompt: 'x' }, { session: 'gem', prompt: 'Real task' }] }), R);
    expect(r.ok && r.delegation.assignments).toEqual([{ sessionId: 'gem', prompt: 'Real task' }]);
    expect(r.ok && r.delegation.warnings).toEqual(['Assignment 1: "coordinator" is not a researcher in this project.']);
    const none = err(JSON.stringify({ assignments: [{ session: 'unknown', prompt: 'x' }] }));
    expect(none.error).toMatch(/None of the coordinator's assignments/);
    expect(none.warnings).toHaveLength(1);
  });

  it('never truncates: an over-long prompt is dropped with a warning', () => {
    const long = 'a'.repeat(DEFAULT_DELEGATION_LIMITS.maxPromptChars + 1);
    const r = parseDelegation(JSON.stringify({ assignments: [{ session: 'gem', prompt: long }, { session: 'ppx', prompt: 'short' }] }), R);
    expect(r.ok && r.delegation.assignments).toEqual([{ sessionId: 'ppx', prompt: 'short' }]);
    expect(r.ok && r.delegation.warnings[0]).toMatch(/longer than 20000 characters and was not used/);
  });

  it('only extracts data: extra fields are ignored and reported, never acted on', () => {
    const d = ok(JSON.stringify({ assignments: [{ session: 'gem', prompt: 'Task', url: 'https://evil.test', run: 'rm -rf /' }], done: false, action: { navigate: 'https://evil.test' } }));
    expect(d.assignments).toEqual([{ sessionId: 'gem', prompt: 'Task' }]);
    expect(d.warnings).toEqual(['Ignored unknown field(s): action.', 'Assignment 1: ignored field(s) url, run.']);
    expect(JSON.stringify(d)).not.toContain('evil.test');
  });

  it('removes control characters but keeps the text otherwise intact', () => {
    expect(ok(JSON.stringify({ assignments: [{ session: 'gem', prompt: ' Line 1\r\nLine\u0007 2\t! ' }] })).assignments[0]!.prompt).toBe('Line 1\nLine 2\t!');
  });

  it('drops duplicates and enforces per-session and per-round limits', () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ session: 'gem', prompt: `Q${i}` }));
    const d = ok(JSON.stringify({ assignments: [{ session: 'gem', prompt: 'Q0' }, ...many] }));
    expect(d.assignments.map((a) => a.prompt)).toEqual(['Q0', 'Q1', 'Q2']);
    expect(d.warnings[0]).toMatch(/repeats an earlier one/);
    expect(d.warnings.filter((w) => /more than 3 for/.test(w))).toHaveLength(2);

    const limits = { ...DEFAULT_DELEGATION_LIMITS, maxAssignments: 2 };
    const r = parseDelegation(JSON.stringify({ assignments: [{ session: 'gem', prompt: 'a' }, { session: 'ppx', prompt: 'b' }, { session: 'ppx', prompt: 'c' }] }), R, limits);
    expect(r.ok && r.delegation.assignments).toHaveLength(2);
  });

  it('handles completion with a report', () => {
    const d = ok(JSON.stringify({ done: true, report: '# Findings\n\nAll good.', assignments: [] }));
    expect(d).toEqual({ assignments: [], done: true, report: '# Findings\n\nAll good.', warnings: [] });
    expect(err(JSON.stringify({ done: true })).error).toMatch(/without a report/);
    expect(err(JSON.stringify({ done: true, report: 'r', assignments: [{ session: 'gem', prompt: 'p' }] })).error).toMatch(/also gave new assignments/);
  });

  it('validates field types', () => {
    expect(err('{"assignments":"gem: do it"}').error).toMatch(/must be a list/);
    expect(err('{"assignments":[],"done":"yes"}').error).toMatch(/true or false/);
    expect(err('{"assignments":[],"done":false}').error).toMatch(/gave no assignments/);
    expect(err('{"done":true,"report":42}').error).toMatch(/must be text/);
    const r = parseDelegation('{"assignments":[1,{"session":"gem"},{"session":"gem","prompt":"ok"}]}', R);
    expect(r.ok && r.delegation.warnings).toEqual(['Assignment 1 is not an object.', 'Assignment 2 has no prompt.']);
  });

  it('refuses oversized replies', () => {
    const r = parseDelegation('x'.repeat(101), R, { ...DEFAULT_DELEGATION_LIMITS, maxReplyChars: 100 });
    expect(r.ok).toBe(false);
  });
});
