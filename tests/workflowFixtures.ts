import type { WorkflowDefinition } from '../src/workflows/types';

// Synthetic workflow on a reserved test domain.
export function sampleWorkflow(over: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return {
    id: 'lookup-orders',
    name: 'Look up orders',
    description: 'Searches each order id and records its status.',
    version: 1,
    parameters: [
      { name: 'orders', type: 'column', required: true },
      { name: 'start', type: 'url', required: false, default: 'https://shop.example.test/orders' },
    ],
    allowedDomains: ['example.test'],
    steps: [
      { id: 'open', type: 'action', action: { type: 'navigate', url: '{{start}}' }, idempotent: true, retry: { maxAttempts: 3, backoffMs: 500, retryOn: ['TIMEOUT', 'NAVIGATION_FAILED'] }, checkpoint: true },
      {
        id: 'each',
        type: 'forEach',
        items: 'orders',
        as: 'order',
        body: [
          { id: 'search', type: 'action', action: { type: 'type', target: { role: 'searchbox', name: 'Order' }, text: '{{order}}', pressEnter: true }, idempotent: false, checkpoint: true },
          { id: 'check', type: 'if', condition: 'page shows {{order.status}}', then: [{ id: 'read', type: 'agent', instruction: 'Read the status of {{order}}.' }], else: [{ id: 'ask', type: 'pauseForUser', message: 'Order {{order}} not found.' }] },
        ],
      },
    ],
    completionCriteria: ['Every order has a status.'],
    ...over,
  };
}
