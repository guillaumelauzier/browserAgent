/**
 * Model and mode drift (Milestone 03, owner decision: drift warns, never
 * blocks, never changes the picker). Pure functions in labelDrift.ts.
 */
import { describe, expect, it } from 'vitest';
import { cleanLabel, driftWarning, labelDrift, observeLabels, type LabelBaseline, MAX_LABEL_CHARS } from '../../src/research/loop/labelDrift';

describe('label drift', () => {
  it('cleans icon ligatures, whitespace and length', () => {
    expect(cleanLabel(' 2.5   Pro keyboard_arrow_down ')).toBe('2.5 Pro');
    expect(cleanLabel('arrow_drop_down')).toBeUndefined();
    expect(cleanLabel('Deep Research close')).toBe('Deep Research close');
    expect(cleanLabel('x'.repeat(500))).toHaveLength(MAX_LABEL_CHARS);
    expect(cleanLabel(undefined)).toBeUndefined();
  });

  it('compares case-insensitively and ignores labels the page does not show', () => {
    expect(labelDrift({ model: '2.5 pro' }, { model: '2.5 Pro' }, 'configured')).toEqual([]);
    expect(labelDrift({}, { model: '2.5 Pro' }, 'configured')).toEqual([]);
    expect(labelDrift({ model: 'Flash' }, {}, 'configured')).toEqual([]);
    expect(labelDrift({ model: 'Flash', mode: 'Canvas' }, { model: 'Pro', mode: 'Deep Research' }, 'first_seen')).toEqual([
      { kind: 'model', expected: 'Pro', shown: 'Flash', basis: 'first_seen' },
      { kind: 'mode', expected: 'Deep Research', shown: 'Canvas', basis: 'first_seen' },
    ]);
  });

  it('keeps the first label seen as the reference and warns once per distinct drift', () => {
    const store: Record<string, LabelBaseline> = {};
    expect(observeLabels(store, 'gem-1', {}, 1)).toEqual({ warnings: [], changed: false });
    expect(store).toEqual({});
    const a = observeLabels(store, 'gem-1', { modelLabel: 'Pro' }, 2);
    expect(a).toMatchObject({ labels: { model: 'Pro' }, warnings: [], changed: true });
    expect(observeLabels(store, 'gem-1', { modelLabel: 'Pro' }, 3).changed).toBe(false);
    const b = observeLabels(store, 'gem-1', { modelLabel: 'Flash' }, 4);
    expect(b.warnings).toEqual([{ kind: 'model', expected: 'Pro', shown: 'Flash', basis: 'first_seen' }]);
    expect(observeLabels(store, 'gem-1', { modelLabel: 'flash' }, 5).warnings).toEqual([]);
    expect(store['gem-1']).toMatchObject({ model: 'Pro', since: 2 });
    // A mode seen later becomes its own reference; other sessions are separate.
    expect(observeLabels(store, 'gem-1', { modelLabel: 'Pro', modeLabel: 'Deep Research' }, 6).warnings).toEqual([]);
    expect(observeLabels(store, 'gem-2', { modelLabel: 'Flash' }, 7).warnings).toEqual([]);
  });

  it('a configured label wins over the first-seen one', () => {
    const store: Record<string, LabelBaseline> = {};
    const r = observeLabels(store, 'gem-1', { modelLabel: 'Flash' }, 1, { model: 'Pro' });
    expect(r.warnings).toEqual([{ kind: 'model', expected: 'Pro', shown: 'Flash', basis: 'configured' }]);
    expect(driftWarning('Gemini', r.warnings[0]!)).toBe(
      'Gemini: the model shown is "Flash", not "Pro" (configured for this session). Recorded as evidence; the loop keeps going, and the extension never changes the model picker. Check the conversation if this matters for the research.',
    );
  });

  it('bounds the warned list', () => {
    const store: Record<string, LabelBaseline> = {};
    observeLabels(store, 'k', { modelLabel: 'M0' }, 0);
    for (let i = 1; i <= 25; i++) observeLabels(store, 'k', { modelLabel: `M${i}` }, i);
    expect(store.k!.warned).toHaveLength(10);
  });
});
