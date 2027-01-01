import { postedFingerprint } from '../../src/research/loop/dispatch';
import type { ChatDriver } from '../../src/research/loop/ChatDriver';
import { DrivePublicationVerifier } from '../../src/research/loop/DriveVerifier';
import { conversationIdentity, sameConversation } from '../../src/research/loop/identity';
import type { DriveFileMeta } from '../../src/integrations/google-drive/DriveClient';
import { AgentError } from '../../src/shared/types/results';
import type { ChatInspection, ChatPlatformId } from '../../src/shared/types/messages';

export const COORD = 'https://chatgpt.com/g/g-p-proj123456/c/coord-0000-1111';
export const PPLX = 'https://www.perplexity.ai/search/research-thread-abc123';
export const GEM = 'https://gemini.google.com/app/gem0000thread1';
export const FOLDER = '1ProjectFolderAbCdEfGh';

export class Clock {
  t = 1_800_000_000_000;
  now = () => this.t;
  tick(ms = 1_000) {
    this.t += ms;
  }
}

/** A reply the fake platform will give: after `polls` inspections, optionally with side effects. */
export interface Scripted {
  text: string;
  polls?: number;
  error?: string;
  onDone?: () => void;
  /** Anchors of the reply (the optional `ChatInspection.links` of the M03 foundation), for free-text delivery tests. */
  links?: { href: string; text: string }[];
}

export interface Conversation {
  url: string;
  platform: ChatPlatformId;
  messages: { role: 'user' | 'assistant'; text: string; links?: { href: string; text: string }[] }[];
  composer: string;
  pending?: Scripted & { left: number };
  lastChange: number;
  blocker?: ChatInspection['blocker'];
  /** Answers each user message. */
  respond: (text: string, conv: Conversation) => Scripted | undefined;
  /** Test switches. */
  failTyping?: boolean;
  unclearSubmit?: boolean;
  /** The page lands somewhere else (deleted chat, new chat). */
  redirectTo?: string;
  /** A coordinator briefed on protocol v2 remembers the project ID from the briefing (#35). */
  projectId?: string;
  /** Answer v1 replies as written, even to a v2 "Next" (an unbriefed coordinator). */
  noV2?: boolean;
  /** Latest-response signals the page reports (Milestone 03: confirmation, interrupted, suggestions…). */
  signals?: Partial<Pick<ChatInspection, 'confirmation' | 'interrupted' | 'research' | 'suggestions' | 'links' | 'sources' | 'conversationTitle' | 'modelLabel' | 'modeLabel'>>;
  /** #33: what pressing a confirmation answer does (default: the request goes away). `again`: the same request comes back. */
  confirmOutcome?: 'answered' | 'unclear' | 'refused' | 'again';
}

/**
 * Three simulated chat conversations behind the ChatDriver interface. Nothing
 * here talks to a real site; the engine sees what the content script would report.
 */
export class FakeChatWorld implements ChatDriver {
  readonly convs = new Map<string, Conversation>();
  readonly tabs = new Map<number, string>();
  readonly calls: { op: string; url: string; text?: string }[] = [];
  private nextTab = 100;

  constructor(private readonly clock: Clock) {}

  add(url: string, platform: ChatPlatformId, respond: Conversation['respond']): Conversation {
    const c: Conversation = { url, platform, messages: [], composer: '', lastChange: 0, respond };
    this.convs.set(conversationIdentity(url)!.key, c);
    return c;
  }

  conv(url: string): Conversation {
    const c = this.convs.get(conversationIdentity(url)!.key);
    if (!c) throw new Error(`no conversation ${url}`);
    return c;
  }

  userTexts(url: string): string[] {
    return this.conv(url).messages.filter((m) => m.role === 'user').map((m) => m.text);
  }

  async open(url: string, known?: number): Promise<number> {
    this.calls.push({ op: 'open', url });
    const c = this.convs.get(conversationIdentity(url)?.key ?? '');
    if (!c) throw new AgentError('INVALID_STATE', `The conversation did not open: the page went to https://chatgpt.com/ instead of ${url}.`, false, { conversationChanged: true });
    if (known !== undefined && this.tabs.get(known) === c.url) return known;
    for (const [id, u] of this.tabs) if (u === c.url) return id;
    const id = this.nextTab++;
    this.tabs.set(id, c.url);
    return id;
  }

  async show(url: string, known?: number) {
    return this.open(url, known);
  }

  private byTab(tabId: number): Conversation {
    const u = this.tabs.get(tabId);
    if (!u) throw new AgentError('TAB_NOT_FOUND', 'closed');
    return this.conv(u);
  }

  async inspect(tabId: number): Promise<ChatInspection> {
    const c = this.byTab(tabId);
    if (c.pending) {
      c.pending.left -= 1;
      if (c.pending.left <= 0) {
        const done = c.pending;
        delete c.pending;
        if (done.error) c.blocker = { kind: 'error', message: done.error };
        else c.messages.push({ role: 'assistant', text: done.text, ...(done.links && { links: done.links }) });
        c.lastChange = this.clock.now();
        done.onDone?.();
      }
    }
    const users = c.messages.filter((m) => m.role === 'user');
    const assistants = c.messages.filter((m) => m.role === 'assistant');
    const out: ChatInspection = {
      url: c.redirectTo ?? c.url,
      title: c.platform,
      composer: { found: true, length: c.composer.length },
      canSend: true,
      generating: !!c.pending,
      userCount: users.length,
      assistantCount: assistants.length,
      lastUserText: (users.at(-1)?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 500),
      ...(users.length && { lastUserFingerprint: postedFingerprint(users.at(-1)?.text ?? '') }),
      ...(users.length > 1 && { previousUserFingerprint: postedFingerprint(users.at(-2)!.text) }),
      markers: [...new Set(users.flatMap((u) => u.text.match(/bia-[0-9a-f]{12}/g) ?? []))],
      lastAssistantText: assistants.at(-1)?.text ?? '',
      quietMs: this.clock.now() - c.lastChange,
    };
    if (c.blocker) out.blocker = c.blocker;
    if (c.signals) Object.assign(out, c.signals);
    // The latest response's anchors (`ChatInspection.links`), for free-text delivery tests.
    const links = assistants.at(-1)?.links;
    if (links) out.links = links;
    return out;
  }

  /** Like the browser driver: only a bound tab that still shows the conversation; never opens one. */
  async peek(tabId: number, url: string): Promise<ChatInspection | undefined> {
    this.calls.push({ op: 'peek', url });
    const u = this.tabs.get(tabId);
    return u && sameConversation(u, url) ? this.inspect(tabId) : undefined;
  }

  async insert(tabId: number, _p: ChatPlatformId, text: string) {
    const c = this.byTab(tabId);
    this.calls.push({ op: 'insert', url: c.url, text });
    if (c.failTyping) {
      c.composer = text.slice(0, 10);
      return { verified: false, method: 'insertText' as const, length: 10, expected: text.length };
    }
    c.composer = text;
    return { verified: true, method: 'insertText' as const, length: text.length, expected: text.length };
  }

  async submit(tabId: number, _p: ChatPlatformId, expected: string) {
    const c = this.byTab(tabId);
    if (c.composer !== expected) throw new AgentError('INVALID_STATE', 'The message box does not hold the exact prompt; nothing was sent.');
    this.calls.push({ op: 'submit', url: c.url, text: expected });
    c.messages.push({ role: 'user', text: expected });
    c.composer = '';
    c.lastChange = this.clock.now();
    const reply = c.respond(expected, c);
    if (reply && c.platform === 'chatgpt') reply.text = asV2Reply(reply.text, expected, c);
    if (reply) c.pending = { ...reply, left: reply.polls ?? 2 };
    if (c.unclearSubmit) {
      // The click happened but the page did not show the message (yet).
      c.messages.pop();
      c.unclearSubmit = false;
      return { sent: 'unclear' as const, evidence: [], userCount: c.messages.filter((m) => m.role === 'user').length };
    }
    return { sent: 'verified' as const, evidence: ['new message'], userCount: c.messages.filter((m) => m.role === 'user').length };
  }

  /** #33: presses the affirmative answer of the confirmation the page shows (synthetic). */
  async confirm(tabId: number, _p: ChatPlatformId, expectedText: string) {
    const c = this.byTab(tabId);
    this.calls.push({ op: 'confirm', url: c.url, text: expectedText });
    const conf = c.signals?.confirmation;
    if (!conf || conf.via === 'text' || conf.text !== expectedText || c.confirmOutcome === 'refused') return { outcome: 'refused' as const, reason: 'synthetic refusal' };
    const option = conf.options.find((o) => /^(yes|create|confirm)/i.test(o)) ?? conf.options[0];
    if (c.confirmOutcome === 'unclear') return { outcome: 'unclear' as const, ...(option && { option }) };
    if (c.confirmOutcome !== 'again') delete c.signals!.confirmation;
    c.lastChange = this.clock.now();
    return { outcome: 'answered' as const, ...(option && { option }) };
  }

  submissions(url?: string) {
    return this.calls.filter((c) => c.op === 'submit' && (!url || c.url === this.conv(url).url));
  }
}

/** An in-memory Drive folder behind the real verifier. */
export class FakeDrive {
  files: DriveFileMeta[] = [];
  folders = new Map<string, string>([[FOLDER, 'DeFi Scoring']]);
  texts = new Map<string, string>();
  authError = false;
  private n = 0;

  constructor(private readonly clock: Clock) {}

  publish(name: string, opts: { folder?: string; text?: string; modified?: number; trashed?: boolean } = {}): DriveFileMeta {
    const id = `1DocFile${String(++this.n).padStart(6, '0')}AbCdEf`;
    const f: DriveFileMeta = {
      id,
      name,
      mimeType: 'application/vnd.google-apps.document',
      parents: [opts.folder ?? FOLDER],
      trashed: !!opts.trashed,
      modifiedTime: new Date(opts.modified ?? this.clock.now()).toISOString(),
      webViewLink: `https://docs.google.com/document/d/${id}/edit`,
    };
    this.files.push(f);
    this.texts.set(id, opts.text ?? `Research document ${name}. `.repeat(20));
    return f;
  }

  verifier(withContent = false) {
    const self = this;
    const meta = {
      async fileMeta(id: string): Promise<DriveFileMeta> {
        if (self.authError) throw new AgentError('AUTH_REQUIRED', 'sign in');
        const folder = self.folders.get(id);
        if (folder) return { id, name: folder, mimeType: 'application/vnd.google-apps.folder', trashed: false };
        const f = self.files.find((x) => x.id === id);
        if (!f) throw new AgentError('NOT_FOUND', 'Google Drive file not found.');
        return { ...f };
      },
      async listFolder(folderId: string, after?: Date): Promise<DriveFileMeta[]> {
        if (self.authError) throw new AgentError('AUTH_REQUIRED', 'sign in');
        return self.files.filter((f) => !f.trashed && f.parents?.includes(folderId) && (!after || Date.parse(f.modifiedTime!) > after.getTime())).map((f) => ({ ...f }));
      },
    };
    // Simulate a read-authorized metadata lookup separately from optional legacy content verification.
    const content = { fileMeta: meta.fileMeta, ...(withContent && { readText: async (f: { id: string }) => self.texts.get(f.id) ?? '' }) };
    return new DrivePublicationVerifier(meta, content);
  }
}

export function delegationJson(researchId: string, round: number, assignments: { agent: 'perplexity' | 'gemini'; prompt: string; file?: string }[]): string {
  return (
    'Here are the assignments.\n```json\n' +
    JSON.stringify({
      type: 'research_delegation',
      project: 'DeFi Scoring',
      research_id: researchId,
      round,
      assignments: assignments.map((a) => ({ agent: a.agent, session_url: 'USER_CONFIGURED_URL', objective: `${a.agent} objective`, prompt: a.prompt, deliverables: ['Doc'], drive_folder: 'PROJECT_FOLDER', expected_file: a.file ?? `${researchId}-${a.agent === 'perplexity' ? 'Perplexity' : 'Gemini'}-Research` })),
      completion: false,
    }) +
    '\n```'
  );
}

/** The agent's report: a v1 publication report, or the v2 delivery report when the prompt named an assignment ID (#35). */
export function reportJson(researchId: string, agent: string, file: DriveFileMeta | { id: string; name: string; webViewLink?: string }, assignmentId?: string): string {
  const url = file.webViewLink ?? `https://docs.google.com/document/d/${file.id}/edit`;
  const body = assignmentId
    ? { type: 'delivery_receipt', assignment_id: assignmentId, agent_id: agent, wave_id: researchId, document_title: file.name, drive_url: url, file_id: file.id, evidence_ids: [], status: 'published' }
    : { type: 'publication_report', research_id: researchId, agent, document_title: file.name, drive_url: url, file_id: file.id, status: 'published' };
  return `Research finished.\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\``;
}

/** Reads the research id, assignment ID (v2) and expected file name out of an agent prompt, as an agent would. */
export function readTask(prompt: string): { researchId: string; file: string; assignmentId?: string } {
  const assignmentId = prompt.match(/^\[Research task [^\s·]+ · assignment ([^\s·]+)/)?.[1];
  return { researchId: prompt.match(/\[Research task ([^\s·]+)/)![1]!, file: prompt.match(/named exactly "([^"]+)"/)![1]!, ...(assignmentId && { assignmentId }) };
}

const NONCE_IN = /\[bia nonce (n-[a-z0-9]+)\]|Copy the nonce (n-[a-z0-9]+)/;

/** A "Next" message in either protocol: the bare v1 word, or v2 with its nonce (and a briefing the first time). */
export const isNext = (text: string) => text === 'Next' || /(^|\n)Next\n\[bia nonce n-[a-z0-9]+\]$/.test(text);

/**
 * A coordinator briefed on protocol v2 (#35): when it is asked with a nonce,
 * it writes what a v1 test script says (research_delegation or
 * research_complete) as the equivalent bia.assignments/v2 envelope, echoing
 * the nonce and the project ID from its briefing. Anything else is answered
 * as written, so malformed replies stay malformed.
 */
export function asV2Reply(text: string, incoming: string, conv: Conversation): string {
  const pid = incoming.match(/"project_id": "([^"]+)"/)?.[1];
  if (pid) conv.projectId = pid;
  if (conv.noV2) return text;
  const m = incoming.match(NONCE_IN);
  const nonce = m?.[1] ?? m?.[2];
  if (!nonce || !conv.projectId) return text;
  const start = text.indexOf('```json');
  const end = start >= 0 ? text.indexOf('```', start + 7) : -1;
  const raw = start >= 0 && end > start ? text.slice(start + 7, end) : text.trim().startsWith('{') ? text : '';
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return text;
  }
  if (o.protocol) return text;
  let v2: Record<string, unknown>;
  if (o.type === 'research_complete') {
    v2 = { type: 'research_complete', protocol: 'bia.assignments/v2', project_id: conv.projectId, nonce, final_summary: o.final_summary ?? '', final_deliverables: o.final_deliverables ?? [] };
  } else if (o.type === 'research_delegation' && Array.isArray(o.assignments)) {
    const waveId = String(o.research_id);
    v2 = {
      type: 'research_assignments',
      protocol: 'bia.assignments/v2',
      project_id: conv.projectId,
      wave_id: waveId,
      wave: o.round,
      nonce,
      assignments: (o.assignments as Record<string, unknown>[]).map((a, i) => ({
        assignment_id: `${waveId}-A${i + 1}`,
        agent_id: a.agent,
        provider: a.agent,
        objective: a.objective,
        prompt: a.prompt,
        deliverables: a.deliverables ?? [],
        ...(a.expected_file !== undefined && { expected_file: a.expected_file }),
        ...(typeof a.drive_folder === 'string' && !/^(PROJECT_FOLDER|CONFIGURED_FOLDER)$/i.test(a.drive_folder) && { drive_folder: a.drive_folder }),
        completion_requirements: a.completion_requirements ?? [],
      })),
      completion: false,
    };
  } else return text;
  return `${start >= 0 ? text.slice(0, start) : ''}\`\`\`json\n${JSON.stringify(v2)}\n\`\`\``;
}
