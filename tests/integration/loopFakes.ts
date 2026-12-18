import type { ChatDriver } from '../../src/research/loop/ChatDriver';
import { DrivePublicationVerifier } from '../../src/research/loop/DriveVerifier';
import { conversationIdentity } from '../../src/research/loop/identity';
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
}

export interface Conversation {
  url: string;
  platform: ChatPlatformId;
  messages: { role: 'user' | 'assistant'; text: string }[];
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
        else c.messages.push({ role: 'assistant', text: done.text });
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
      lastUserText: (users.at(-1)?.text ?? '').replace(/\s+/g, ' ').slice(0, 500),
      markers: [...new Set(users.flatMap((u) => u.text.match(/bia-[0-9a-f]{12}/g) ?? []))],
      lastAssistantText: assistants.at(-1)?.text ?? '',
      quietMs: this.clock.now() - c.lastChange,
    };
    if (c.blocker) out.blocker = c.blocker;
    return out;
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
    if (reply) c.pending = { ...reply, left: reply.polls ?? 2 };
    if (c.unclearSubmit) {
      // The click happened but the page did not show the message (yet).
      c.messages.pop();
      c.unclearSubmit = false;
      return { sent: 'unclear' as const, evidence: [], userCount: c.messages.filter((m) => m.role === 'user').length };
    }
    return { sent: 'verified' as const, evidence: ['new message'], userCount: c.messages.filter((m) => m.role === 'user').length };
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
    const content = { readText: async (f: { id: string }) => self.texts.get(f.id) ?? '' };
    return new DrivePublicationVerifier(meta, withContent ? content : undefined);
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

export function reportJson(researchId: string, agent: string, file: DriveFileMeta | { id: string; name: string; webViewLink?: string }): string {
  return `Research finished.\n\`\`\`json\n${JSON.stringify({ type: 'publication_report', research_id: researchId, agent, document_title: file.name, drive_url: file.webViewLink ?? `https://docs.google.com/document/d/${file.id}/edit`, file_id: file.id, status: 'published' })}\n\`\`\``;
}

/** Reads the research id and expected file name out of an agent prompt, as an agent would. */
export function readTask(prompt: string): { researchId: string; file: string } {
  return { researchId: prompt.match(/\[Research task ([^\s·]+)/)![1]!, file: prompt.match(/named exactly "([^"]+)"/)![1]! };
}
