/**
 * ADR-014 owner decisions D1–D6 (accepted 2026-12-19, issue #11) as typed
 * constants. Not wired into the runtime: rollout gates 4–5 will reuse these
 * values unchanged. Everything here is code-owned policy; models and page
 * content cannot set roles, priorities, limits or TTLs.
 */
import type { ActionType } from '../../shared/types/actions';
import type { ExecutionMode } from '../../shared/types/settings';
import type { SimulationOptions } from './simulation';
import { BUDGET_KEYS, type AgentRole, type CapabilityGrant, type EffectClass, type ResourceKey } from './types';

export const ADR014_ROLE_IDS = ['coordinator', 'reader', 'writer', 'researcher'] as const;
export type Adr014RoleId = (typeof ADR014_ROLE_IDS)[number];

/** D3: delegation limits. Depth counts levels below the root task. */
export const ADR014_LIMITS = { maxDelegationDepth: 2, maxChildren: 3, writersPerResource: 1 } as const;

/**
 * D4: maximum lease TTL per resource kind, renewable by the holder under the
 * same fence. `conv` (research conversations) is deliberately absent: it
 * follows the M7 per-conversation lease (#36), so until then it cannot be
 * leased through this table.
 */
export const ADR014_LEASE_TTL_MS: Readonly<Record<'tab' | 'sheet', number>> = Object.freeze({ tab: 60_000, sheet: 120_000 });

/** D5: arbitration priority from role only (writer > researcher > reader > coordinator); ties then break on depth. */
export const ADR014_ROLE_PRIORITY: Readonly<Record<Adr014RoleId, number>> = Object.freeze({ writer: 3, researcher: 2, reader: 1, coordinator: 0 });

/** D6: budget dimensions at launch. Tokens and money wait for reliable M8 usage reporting. */
export const ADR014_BUDGET_DIMENSIONS = BUDGET_KEYS;

/** Tools that only observe or move between pages. */
export const READ_TOOLS = ['navigate', 'back', 'forward', 'reload', 'snapshot', 'extractText', 'inspectPage', 'screenshot', 'scroll', 'waitFor', 'listTabs', 'switchTab'] as const satisfies readonly ActionType[];
/** Tools that change page or external state. */
export const WRITE_TOOLS = ['click', 'clickAt', 'type', 'pressKey', 'select', 'check'] as const satisfies readonly ActionType[];

/**
 * What the user granted for one task: the outer bound every role is cut
 * from. Resource keys are `sheet:<id>`, `conv:<id>` and so on.
 */
export interface TaskScope {
  tools: readonly ActionType[];
  effects: readonly EffectClass[];
  domains?: readonly string[];
  tabs: readonly number[];
  resources: readonly ResourceKey[];
  executionMode: ExecutionMode;
}

const kindOf = (r: ResourceKey) => r.slice(0, r.indexOf(':'));
const only = <T>(from: readonly T[], allowed: readonly T[]) => from.filter((x) => allowed.includes(x));
/** Never more autonomous than `supervised`, so writes keep their per-action approval. */
const capMode = (m: ExecutionMode): ExecutionMode => (m === 'autonomous' ? 'supervised' : m);

/**
 * D1/D2 roles for one task scope. No role adds anything the scope lacks, and
 * none includes `spend` (D6). The coordinator's grant carries the scope's
 * write tools and effects only so it can hand them to a writer or researcher
 * (a child grant must be a subset of its parent's); `self` keeps it to reads.
 */
export function adr014Roles(scope: TaskScope): AgentRole[] {
  const effects = scope.effects.filter((e) => e !== 'spend');
  const base = {
    ...(scope.domains !== undefined && { domains: [...scope.domains] }),
    tabs: [...scope.tabs],
  };
  const readTools = only(scope.tools, READ_TOOLS);
  return [
    {
      id: 'coordinator',
      description: 'Plans the task, reads, and delegates; never writes itself.',
      grant: { ...base, tools: [...scope.tools], effects, resources: [...scope.resources], executionMode: scope.executionMode, maxDelegationDepth: ADR014_LIMITS.maxDelegationDepth, maxChildren: ADR014_LIMITS.maxChildren },
      onChildFailure: 'escalate',
      self: { tools: [...READ_TOOLS], effects: ['read'] },
      priority: ADR014_ROLE_PRIORITY.coordinator,
    },
    {
      id: 'reader',
      description: 'Read-only extraction on leased tabs and granted sites.',
      grant: { ...base, tools: readTools, effects: only(effects, ['read']), resources: [], executionMode: scope.executionMode, maxDelegationDepth: 0, maxChildren: 0 },
      onChildFailure: 'escalate',
      // D2: a failed reader escalates, unless its parent marked it required for the step.
      asChild: { onFailure: 'escalate', whenRequired: 'fail' },
      priority: ADR014_ROLE_PRIORITY.reader,
    },
    {
      id: 'writer',
      description: 'Writes one leased external resource; every external write stays approval-gated.',
      grant: {
        ...base,
        tools: only(scope.tools, [...READ_TOOLS, ...WRITE_TOOLS]),
        effects: only(effects, ['read', 'browser.write', 'external.write']),
        resources: scope.resources.filter((r) => kindOf(r) !== 'conv'),
        executionMode: capMode(scope.executionMode),
        maxDelegationDepth: 0,
        maxChildren: 0,
      },
      onChildFailure: 'escalate',
      asChild: { onFailure: 'escalate' },
      maxResources: 1,
      exclusiveResources: true,
      priority: ADR014_ROLE_PRIORITY.writer,
    },
    {
      id: 'researcher',
      description: 'Works one leased research conversation (M7).',
      grant: {
        ...base,
        tools: only(scope.tools, [...READ_TOOLS, ...WRITE_TOOLS]),
        effects: only(effects, ['read', 'browser.write', 'external.write']),
        resources: scope.resources.filter((r) => kindOf(r) === 'conv'),
        executionMode: capMode(scope.executionMode),
        maxDelegationDepth: 0,
        maxChildren: 0,
      },
      onChildFailure: 'escalate',
      asChild: { onFailure: 'escalate' },
      maxResources: 1,
      exclusiveResources: true,
      priority: ADR014_ROLE_PRIORITY.researcher,
    },
  ];
}

/** The root grant for a task: the user's scope as a coordinator may hold it. */
export function adr014RootGrant(scope: TaskScope): CapabilityGrant {
  return adr014Roles(scope)[0]!.grant;
}

/** Simulation options carrying D4. */
export const ADR014_SIMULATION_OPTIONS: SimulationOptions = Object.freeze({ leaseTtlMs: ADR014_LEASE_TTL_MS });
