import { expect, it } from 'vitest';
import { compileControlFlow } from '../../src/agent/deterministic/controlFlow';

it('uses the named controls and numeric bound from the instruction', () => {
  expect(compileControlFlow('Click the "Add row" button until there are exactly 7 visible Remove buttons.')).toMatchObject({
    kind: 'until',
    condition: { kind: 'count_assert', comparator: 'exactly', expected: 7, target: { name: 'Remove', role: 'button' } },
    effect: { kind: 'click', target: { name: 'Add row', role: 'button' }, times: 1 },
    limit: 20,
  });
});

it.each([
  'Click the Add button twice until exactly five Remove buttons are visible.',
  'Click the Add button and close the tab until exactly five Remove buttons are visible.',
  'Click the Add link until exactly five Remove buttons are visible.',
  'Click the Add button until the page looks ready.',
  'Click the Add button until exactly five Remove buttons are visible. Do not click the Add button.',
  'Click the Add button until exactly five Remove buttons are visible. Leave the Terms checkbox unchanged then click the Delete button.',
  'If the Terms checkbox is checked, click the Add button, otherwise click the Delete button.',
])('does not partially compile %s', (instruction) => {
  expect(compileControlFlow(instruction)).toBeUndefined();
});
