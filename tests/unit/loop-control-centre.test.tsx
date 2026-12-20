/**
 * Control centre view (workstream H): one row per project, approvals and
 * blocked work across projects, page-level pause all and emergency stop.
 * Synthetic data only.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoopOverview, ProjectOverview } from '../../src/research/loop/overview';
import { ControlCentreView, type ControlCentreViewProps } from '../../src/ui/components/loop/ControlCentre';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const T0 = Date.UTC(2026, 11, 1, 12);
function row(id: string, name: string, over: Partial<ProjectOverview> = {}): ProjectOverview {
  return {
    id,
    name,
    linked: false,
    status: 'running',
    phase: 'researching',
    coordinator: { generation: 1, rollover: 'none' },
    researchers: [],
    gates: { delivery: { state: 'not_started', problems: 0 }, register: { state: 'not_configured', problems: 0 } },
    approvals: [],
    blocked: [],
    notifyWithName: false,
    lastActivityAt: T0,
    ...over,
  };
}

const pooled = row('loop-pool', 'Synthetic pool study', {
  linked: true,
  status: 'awaiting_user',
  wave: { seq: 3, label: 'W-003', state: 'dispatching', total: 4, completed: 1 },
  coordinator: { generation: 2, rollover: 'proposed' },
  researchers: [
    { id: 'r-1', label: 'Perplexity 1', provider: 'perplexity', required: true, status: 'writing', leaseExpiresAt: T0 + 60_000 },
    { id: 'r-2', label: 'Gemini 1', provider: 'gemini', required: true, status: 'blocked', problem: 'Sign in again' },
    { id: 'r-3', label: 'Gemini 2', provider: 'gemini', required: false, status: 'idle', cooldownUntil: T0 + 120_000, cooldownScope: 'account' },
  ],
  gates: { delivery: { state: 'closed', problems: 1 }, register: { state: 'closed', problems: 2, lastReadAt: T0 } },
  blockerReason: 'A required researcher is blocked.',
  approvals: [{ kind: 'rollover_approval', label: 'The coordinator conversation is full: approve a coordinator rollover.' }],
  blocked: [{ kind: 'session', label: 'Gemini 1', state: 'auth_required', problem: 'Sign in again' }],
});
const two = row('loop-two', 'Synthetic two-agent study', { researchers: [{ id: 'perplexity', label: 'Perplexity', provider: 'perplexity', required: true, status: 'verified' }] });
const overview: LoopOverview = {
  at: T0,
  projects: [pooled, two],
  approvals: pooled.approvals.map((a) => ({ ...a, projectId: pooled.id, projectName: pooled.name })),
  blocked: pooled.blocked.map((b) => ({ ...b, projectId: pooled.id, projectName: pooled.name })),
  counts: { running: 1, paused: 0, needsOwner: 1, total: 2 },
};

const noop = () => undefined;
const props = (over: Partial<ControlCentreViewProps> = {}): ControlCentreViewProps => ({ overview, busy: false, onOpen: noop, onCommand: noop, onPauseAll: noop, onEmergencyStop: noop, onNotifyWithName: noop, ...over });

describe('ControlCentreView', () => {
  it('shows every project with status, wave, coordinator, researchers, gates and blocker', () => {
    const html = renderToStaticMarkup(<ControlCentreView {...props()} />);
    expect(html).toContain('data-testid="control-centre-row-loop-pool"');
    expect(html).toContain('data-testid="control-centre-row-loop-two"');
    expect(html).toContain('W-003 · 1/4 · dispatching');
    expect(html).toContain('gen 2');
    expect(html).toContain('rollover proposed');
    expect(html).toMatch(/Perplexity 1.*writing.*leased/s);
    expect(html).toMatch(/Gemini 2.*cooldown/s);
    expect(html).toContain('register: closed (2 problems)');
    expect(html).toContain('A required researcher is blocked.');
    expect(html).toContain('2 projects · 1 running');
    expect(html).toContain('1 need you');
    expect(html).toMatch(/Pending approvals.*Synthetic pool study.*approve a coordinator rollover/s);
    expect(html).toMatch(/Blocked or failed.*Gemini 1 \(auth required\).*Sign in again/s);
    expect(html).not.toMatch(/https?:\/\//);
  });

  it('enables Pause and Resume from the row status, and Pause all only with a running loop', () => {
    const html = renderToStaticMarkup(<ControlCentreView {...props({ overview: { ...overview, counts: { ...overview.counts, running: 0 } } })} />);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="control-centre-pause-all"/);
    expect(html).toMatch(/<button[^>]*data-testid="control-centre-emergency-stop"[^>]*>Emergency stop: all loops/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="control-centre-emergency-stop"/);
  });

  describe('interactions', () => {
    let host: HTMLDivElement;
    let root: Root;
    beforeEach(() => {
      host = document.createElement('div');
      document.body.append(host);
      root = createRoot(host);
    });
    afterEach(() => {
      act(() => root.unmount());
      host.remove();
    });

    it('wires Open, Pause, Resume, Pause all, emergency stop and the alert opt-in', () => {
      const onOpen = vi.fn();
      const onCommand = vi.fn();
      const onPauseAll = vi.fn();
      const onEmergencyStop = vi.fn();
      const onNotifyWithName = vi.fn();
      act(() => root.render(<ControlCentreView {...props({ onOpen, onCommand, onPauseAll, onEmergencyStop, onNotifyWithName })} />));
      const inRow = (id: string, text: string) => [...host.querySelectorAll(`[data-testid="control-centre-row-${id}"] button`)].find((b) => b.textContent === text) as HTMLButtonElement;
      act(() => inRow('loop-pool', 'Open').click());
      expect(onOpen).toHaveBeenCalledWith('loop-pool');
      expect(inRow('loop-pool', 'Pause').disabled).toBe(true);
      act(() => inRow('loop-pool', 'Resume').click());
      act(() => inRow('loop-two', 'Pause').click());
      expect(onCommand.mock.calls.map(([p, a]) => [p.id, a])).toEqual([
        ['loop-pool', 'resume'],
        ['loop-two', 'pause'],
      ]);
      expect(inRow('loop-two', 'Resume').disabled).toBe(true);
      act(() => (host.querySelector('[data-testid="control-centre-pause-all"]') as HTMLButtonElement).click());
      act(() => (host.querySelector('[data-testid="control-centre-emergency-stop"]') as HTMLButtonElement).click());
      expect(onPauseAll).toHaveBeenCalledTimes(1);
      expect(onEmergencyStop).toHaveBeenCalledTimes(1);
      act(() => (host.querySelector('[data-testid="control-centre-row-loop-two"] input[type="checkbox"]') as HTMLInputElement).click());
      expect(onNotifyWithName.mock.calls[0]![1]).toBe(true);
      // An approval link opens its project.
      act(() => (host.querySelector('[data-testid="control-centre-approvals"] button') as HTMLButtonElement).click());
      expect(onOpen).toHaveBeenLastCalledWith('loop-pool');
    });
  });
});
