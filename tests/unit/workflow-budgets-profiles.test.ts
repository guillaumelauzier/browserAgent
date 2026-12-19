import { describe, expect, it } from 'vitest';
import { classifyAction, profileFor, type PolicyContext } from '../../src/security/policy/SecurityPolicy';
import type { BrowserAction } from '../../src/shared/types/actions';
import { validateWorkflowDefinition } from '../../src/workflows/schema';
import { sampleWorkflow } from '../workflowFixtures';
import { el } from '../agent/helpers';

const base: PolicyContext = { url: 'https://shop.test/orders', initiator: 'workflow', mode: 'autonomous', domainPolicy: { mode: 'open', allow: [], block: [] } };
const click: BrowserAction = { type: 'click', target: { name: 'Next' } };
const routine = el({ role: 'link', tag: 'a', name: 'Next' });

describe('per-domain permission profiles in the security policy (M5 phase 5.4)', () => {
  it('without profiles the decision is unchanged', () => {
    expect(classifyAction(click, { ...base, target: routine })).toEqual({ level: 'low', reasons: [], requiresApproval: false });
  });

  it('read_only blocks every page-changing action on matching pages, before anything runs', () => {
    const ctx = { ...base, target: routine, domainProfiles: [{ domain: '*.shop.test', mode: 'read_only' as const }], url: 'https://www.shop.test/orders' };
    const changing: BrowserAction[] = [
      click,
      { type: 'type', target: { label: 'Search' }, text: 'x' },
      { type: 'pressKey', key: 'Escape' },
      { type: 'select', target: { label: 'Size' }, value: 'M' },
      { type: 'check', target: { label: 'Agree' }, checked: true },
      { type: 'clickAt', x: 1, y: 1, description: 'x' } as BrowserAction,
    ];
    for (const a of changing) {
      const d = classifyAction(a, ctx);
      expect(d.level, a.type).toBe('blocked');
      expect(d.reasons.join(' ')).toContain('read-only permission profile');
    }
  });

  it('read_only still allows reading, scrolling, waiting and navigating', () => {
    const ctx = { ...base, domainProfiles: [{ domain: 'shop.test', mode: 'read_only' as const }] };
    const reads: BrowserAction[] = [
      { type: 'extractText' },
      { type: 'snapshot' },
      { type: 'scroll', direction: 'down' },
      { type: 'waitFor', condition: { kind: 'loadComplete' } },
      { type: 'navigate', url: 'https://shop.test/a' },
      { type: 'reload' },
    ];
    for (const a of reads) expect(classifyAction(a, ctx).level, a.type).toBe('low');
  });

  it('approve_changes asks a person for every change, even in autonomous mode', () => {
    const d = classifyAction(click, { ...base, target: routine, domainProfiles: [{ domain: 'shop.test', mode: 'approve_changes' }] });
    expect(d).toMatchObject({ level: 'sensitive', requiresApproval: true });
    expect(d.reasons.join(' ')).toContain('needs your approval for every change on shop.test');
    // Reading is not gated.
    expect(classifyAction({ type: 'extractText' }, { ...base, domainProfiles: [{ domain: 'shop.test', mode: 'approve_changes' }] }).requiresApproval).toBe(false);
  });

  it('does not apply to other hosts and never relaxes the global rules', () => {
    expect(classifyAction(click, { ...base, url: 'https://other.test/', target: routine, domainProfiles: [{ domain: 'shop.test', mode: 'read_only' }] }).level).toBe('low');
    // A blocklisted host stays blocked whatever the profile.
    const blocked = classifyAction({ type: 'extractText' }, { ...base, domainPolicy: { mode: 'open', allow: [], block: ['shop.test'] }, domainProfiles: [{ domain: 'shop.test', mode: 'approve_changes' }] });
    expect(blocked.level).toBe('blocked');
  });

  it('matches the embedded frame too, and the strictest profile wins', () => {
    const profiles = [
      { domain: 'shop.test', mode: 'approve_changes' as const },
      { domain: 'pay.test', mode: 'read_only' as const },
    ];
    expect(classifyAction(click, { ...base, frameUrl: 'https://pay.test/widget', target: routine, domainProfiles: profiles }).level).toBe('blocked');
    expect(profileFor(profiles, ['https://shop.test/', 'https://pay.test/'])).toEqual({ mode: 'read_only', domain: 'pay.test' });
    expect(profileFor(profiles, ['https://shop.test/'])).toEqual({ mode: 'approve_changes', domain: 'shop.test' });
    expect(profileFor(profiles, [undefined, 'not a url'])).toBeUndefined();
  });
});

describe('budget and domainProfiles in workflow definitions', () => {
  it('accepts a budget and profiles, normalising domains', () => {
    const r = validateWorkflowDefinition(sampleWorkflow({ budget: { maxActions: 20, maxPages: 5, maxMinutes: 10 }, domainProfiles: [{ domain: ' Shop.TEST ', mode: 'read_only' }] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.definition.budget).toEqual({ maxActions: 20, maxPages: 5, maxMinutes: 10 });
    expect(r.definition.domainProfiles).toEqual([{ domain: 'shop.test', mode: 'read_only' }]);
  });

  it('rejects malformed budgets and profiles with a path for each problem', () => {
    const bad = (over: Record<string, unknown>) => {
      const r = validateWorkflowDefinition({ ...sampleWorkflow(), ...over });
      return r.ok ? [] : r.errors.map((e) => e.path);
    };
    expect(bad({ budget: {} })).toEqual(['budget']);
    expect(bad({ budget: 5 })).toEqual(['budget']);
    expect(bad({ budget: { maxActions: 0, maxPages: 1.5, maxMinutes: 100_000, extra: 1 } })).toEqual(['budget.extra', 'budget.maxActions', 'budget.maxPages', 'budget.maxMinutes']);
    expect(bad({ domainProfiles: [] })).toEqual(['domainProfiles']);
    expect(
      bad({
        domainProfiles: [
          { domain: 'https://shop.test/', mode: 'read_only' },
          { domain: 'a.test', mode: 'anything_goes' },
          { domain: 'b.test', mode: 'read_only' },
          { domain: 'B.test', mode: 'approve_changes' },
          { domain: 'c.test', mode: 'read_only', note: 'x' },
          'd.test',
        ],
      }),
    ).toEqual(['domainProfiles[0].domain', 'domainProfiles[1].mode', 'domainProfiles[3].domain', 'domainProfiles[4].note', 'domainProfiles[5]']);
  });
});
