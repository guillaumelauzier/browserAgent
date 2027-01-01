/** Owner-mediated packet exchange. This module has no browser or network port for arbitrary actions. */
export const INBOX_CHANNEL = 'bia-local-task-inbox';
export const CAPABILITY = 'check_page_title';
export const MAX_PACKET = 1024;
const TTL_MS = 15 * 60_000;
const MAX_GRANTS = 4;
const MAX_TASKS = 8;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

type Operation = 'propose_task' | 'get_task_status' | 'cancel_task' | 'get_released_result';
type Packet = { operation: Operation; clientId: string; grantId: string; requestId: string };
type Stage = 'pending' | 'running' | 'verified' | 'uncertain' | 'cancelled';
type Evidence = 'title_present' | 'title_missing';

export interface Target {
  projectId: string;
  revision: number;
  environmentId: string;
  tabId: number;
  documentId: string;
  address: string;
}

interface Task {
  id: string;
  stage: Stage;
  history: { state: Stage; at: number }[];
  evidence?: Evidence;
  releasedAt?: number;
}
interface Grant {
  id: string;
  clientId: string;
  expiresAt: number;
  target: Target;
  tasks: Task[];
}
type Reply =
  | { status: Stage; requestId: string; evidence?: Evidence }
  | { status: 'unavailable' | 'not_released' | 'capacity'; requestId: string };

export type InboxCommand =
  | { operation: 'overview' }
  | { operation: 'preview' }
  | { operation: 'pair'; clientId: string; target: Target }
  | { operation: 'import'; text: string }
  | { operation: 'approve' | 'release'; grantId: string; requestId: string }
  | { operation: 'revoke'; grantId: string };
export type InboxResult = { grants: Grant[]; target?: Target; reply?: Reply; pairing?: { version: 1; clientId: string; grantId: string; capability: typeof CAPABILITY } };

export class InboxError extends Error {}

export function inboxErrorMessage(error: unknown): string {
  return error instanceof InboxError ? error.message : 'The local inbox could not finish. Refresh the inbox before trying again.';
}

export interface InboxPorts {
  read(): Promise<Grant[]>;
  save(grants: Grant[]): Promise<void>;
  current(target?: Target): Promise<Target | undefined>;
  observe(target: Target): Promise<Evidence | undefined>;
  now?: () => number;
}

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const sameTarget = (a: Target | undefined, b: Target | undefined): boolean => !!a && !!b && a.projectId === b.projectId && a.revision === b.revision &&
  a.environmentId === b.environmentId && a.tabId === b.tabId && a.documentId === b.documentId && a.address === b.address;

function packet(text: unknown): Packet {
  if (typeof text !== 'string' || text.length > MAX_PACKET) throw new InboxError('Paste a bounded, version 1 task packet.');
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new InboxError('The task packet is invalid JSON.'); }
  if (!object(value) || value.version !== 1 || !id(value.clientId) || !id(value.grantId) || !id(value.requestId)) {
    throw new InboxError('The packet needs valid client, pairing and request IDs.');
  }
  const { operation, clientId, grantId, requestId } = value;
  if (operation === 'propose_task' ? value.capability !== CAPABILITY || Object.keys(value).length !== 6 :
      !['get_task_status', 'cancel_task', 'get_released_result'].includes(String(operation)) || Object.keys(value).length !== 5) {
    throw new InboxError('Only the page-title capability and its status, cancellation and result packets are allowed.');
  }
  if (operation !== 'propose_task' && operation !== 'get_task_status' && operation !== 'cancel_task' && operation !== 'get_released_result') {
    throw new InboxError('Unknown task operation.');
  }
  return { operation, clientId, grantId, requestId };
}

function status(task: Task): { status: Stage; requestId: string } {
  return { status: task.stage, requestId: task.id };
}

export class LocalTaskInbox {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly executing = new Set<Task['id']>();
  private readonly now: () => number;

  constructor(private readonly io: InboxPorts) {
    this.now = io.now ?? Date.now;
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async ledger(): Promise<Grant[]> {
    const saved = await this.io.read();
    const grants = saved.filter((grant) => grant.expiresAt > this.now());
    let changed = grants.length !== saved.length;
    for (const grant of grants) {
      for (const task of grant.tasks) {
        if (task.stage === 'running' && !this.executing.has(`${grant.id}:${task.id}`)) {
          this.record(task, 'uncertain');
          changed = true;
        }
      }
    }
    if (changed) await this.io.save(grants);
    return grants;
  }

  invalidateTab(tabId: number): Promise<void> {
    return this.exclusive(async () => {
      const grants = await this.ledger();
      const remaining = grants.filter((grant) => grant.target.tabId !== tabId);
      if (remaining.length !== grants.length) await this.io.save(remaining);
    });
  }

  handle(command: InboxCommand): Promise<InboxResult> {
    if (command.operation === 'approve') return this.approve(command.grantId, command.requestId);
    return this.exclusive(async () => {
      const grants = await this.ledger();
      switch (command.operation) {
        case 'overview': return { grants };
        case 'preview': {
          const target = await this.io.current();
          if (!target) throw new InboxError('Open an accessible page in one active test project, then preview again.');
          return { grants, target };
        }
        case 'pair': {
          if (!id(command.clientId)) throw new InboxError('Enter the client’s UUID v4.');
          const target = await this.io.current();
          if (!target || !sameTarget(target, command.target)) throw new InboxError('The active page or project changed. Preview the page again.');
          if (grants.length >= MAX_GRANTS || grants.some((g) => g.clientId === command.clientId || g.target.projectId === target.projectId || g.target.tabId === target.tabId)) {
            throw new InboxError('This project, tab or client is already paired, or the inbox is full. Revoke a pairing first.');
          }
          const grantId = crypto.randomUUID();
          grants.push({ id: grantId, clientId: command.clientId, target, expiresAt: this.now() + TTL_MS, tasks: [] });
          await this.io.save(grants);
          return { grants, pairing: { version: 1, clientId: command.clientId, grantId, capability: CAPABILITY } };
        }
        case 'revoke': {
          const remaining = grants.filter((grant) => grant.id !== command.grantId);
          await this.io.save(remaining);
          return { grants: remaining };
        }
        case 'release': {
          const { task } = await this.attached(grants, command.grantId, command.requestId);
          if (task.stage !== 'verified' || !task.evidence) throw new InboxError('Only verified evidence can be released.');
          task.releasedAt ??= this.now();
          await this.io.save(grants);
          return { grants, reply: { ...status(task), evidence: task.evidence } };
        }
        case 'import': return this.import(grants, packet(command.text));
        default: throw new InboxError('Unknown inbox operation.');
      }
    });
  }

  private async import(grants: Grant[], p: Packet): Promise<InboxResult> {
    const unavailable: Reply = { status: 'unavailable', requestId: p.requestId };
    const grant = grants.find((g) => g.id === p.grantId && g.clientId === p.clientId);
    if (!grant || !await this.stillBound(grant)) return { grants, reply: unavailable };
    let task = grant.tasks.find((t) => t.id === p.requestId);
    if (!task) {
      if (p.operation !== 'propose_task') return { grants, reply: unavailable };
      if (grant.tasks.length >= MAX_TASKS) return { grants, reply: { status: 'capacity', requestId: p.requestId } };
      task = { id: p.requestId, stage: 'pending', history: [{ state: 'pending', at: this.now() }] };
      grant.tasks.push(task);
      await this.io.save(grants);
    }
    if (p.operation === 'cancel_task' && (task.stage === 'pending' || task.stage === 'running')) {
      this.record(task, 'cancelled');
      await this.io.save(grants);
    }
    if (p.operation === 'get_released_result') {
      return { grants, reply: task.stage === 'verified' && task.releasedAt !== undefined && task.evidence
        ? { ...status(task), evidence: task.evidence }
        : { status: 'not_released', requestId: task.id } };
    }
    return { grants, reply: status(task) };
  }

  private record(task: Task, state: Stage) {
    task.stage = state;
    task.history.push({ state, at: this.now() });
  }

  private async stillBound(grant: Grant): Promise<boolean> {
    const observed = await this.io.current(grant.target);
    return this.now() < grant.expiresAt && sameTarget(grant.target, observed);
  }

  private async attached(grants: Grant[], grantId: string, requestId: string): Promise<{ grant: Grant; task: Task }> {
    const grant = grants.find((g) => g.id === grantId);
    const task = grant?.tasks.find((t) => t.id === requestId);
    if (!grant || !task || !await this.stillBound(grant)) throw new InboxError('This request has expired or its page or project changed. Revoke and pair again.');
    return { grant, task };
  }

  private async approve(grantId: string, requestId: string): Promise<InboxResult> {
    const key = `${grantId}:${requestId}`;
    const claim = await this.exclusive(async () => {
      const grants = await this.ledger();
      const { grant, task } = await this.attached(grants, grantId, requestId);
      if (task.stage !== 'pending') return { result: { grants, reply: status(task) } };
      if (this.executing.size >= MAX_GRANTS) throw new InboxError('Too many page checks are in progress.');
      if (grant.tasks.some((t) => t.stage === 'running')) throw new InboxError('Wait for the current page check in this project.');
      this.record(task, 'running');
      await this.io.save(grants);
      this.executing.add(key);
      return { target: grant.target };
    });
    if ('result' in claim && claim.result) return claim.result;
    let first: Evidence | undefined;
    let second: Evidence | undefined;
    try {
      first = await this.io.observe(claim.target);
      if (first && await this.exclusive(async () => (await this.ledger()).some((grant) => grant.id === grantId &&
        grant.tasks.some((task) => task.id === requestId && task.stage === 'running')))) {
        second = await this.io.observe(claim.target);
      }
    } catch { /* Missing or interrupted observations do not make a receipt. */ }
    return this.exclusive(async () => {
      try {
        const grants = await this.ledger();
        const grant = grants.find((g) => g.id === grantId);
        const task = grant?.tasks.find((t) => t.id === requestId);
        if (!grant || !task) return { grants, reply: { status: 'unavailable', requestId } };
        if (task.stage === 'running') {
          if (first && first === second && await this.stillBound(grant)) {
            this.record(task, 'verified');
            task.evidence = first;
          } else this.record(task, 'uncertain');
          await this.io.save(grants);
        }
        return { grants, reply: status(task) };
      } finally { this.executing.delete(key); }
    });
  }
}
