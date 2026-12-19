/**
 * A browser with ChatGPT's new-chat page for the automatic coordinator
 * replacement (#31): a new background tab shows an empty new chat; the first
 * submit makes it a conversation at the address the test chose (as ChatGPT
 * assigns /c/<id>), from then on served by the FakeChatWorld. Synthetic only.
 */
import type { NewChatOpener } from '../../src/research/loop/ChatDriver';
import type { ChatInspection, ChatPlatformId } from '../../src/shared/types/messages';
import { AgentError } from '../../src/shared/types/results';
import type { Clock, Conversation, FakeChatWorld, Scripted } from './loopFakes';

export interface NewChatOptions {
  /** The address ChatGPT gives the new chat on its first message. */
  assign: string;
  /** How the new conversation answers each message (the handoff first). */
  respond: (text: string, conv: Conversation) => Scripted | undefined;
  /** The page the new tab lands on instead of the new-chat page (a sign-in redirect). */
  landAt?: string;
  blocker?: ChatInspection['blocker'];
  /** The new chat already shows a message. */
  notEmpty?: boolean;
  /** Typing does not complete this many times. */
  failTyping?: number;
  /** Send is disabled (nothing clicked) this many times. */
  sendDisabled?: number;
  /** Send was clicked but the page never showed the message. */
  unclear?: boolean;
  /** ChatGPT never gives the chat an address. */
  noAddress?: boolean;
  /** Opening the tab fails. */
  openFails?: boolean;
}

interface NewTab {
  url: string;
  composer: string;
  assigned?: string;
}

export class NewChatBrowser implements NewChatOpener {
  readonly opened: string[] = [];
  readonly tabs = new Map<number, NewTab>();
  private next = 900;

  constructor(
    readonly world: FakeChatWorld,
    private readonly clock: Clock,
    public o: NewChatOptions,
  ) {}

  async openNewChat(url: string): Promise<number> {
    this.opened.push(url);
    if (this.o.openFails) throw new AgentError('TIMEOUT', 'The page did not load.');
    const id = this.next++;
    this.tabs.set(id, { url: this.o.landAt ?? url, composer: '' });
    return id;
  }

  open(url: string, known?: number) {
    return this.world.open(url, known);
  }

  async inspect(tabId: number, platform: ChatPlatformId): Promise<ChatInspection> {
    const t = this.tabs.get(tabId);
    if (t?.assigned || !t) {
      const ins = await this.world.inspect(tabId);
      return this.o.noAddress && t ? { ...ins, url: t.url } : ins;
    }
    return {
      url: t.url,
      title: platform,
      composer: { found: true, length: t.composer.length },
      canSend: true,
      generating: false,
      userCount: this.o.notEmpty ? 1 : 0,
      assistantCount: this.o.notEmpty ? 1 : 0,
      lastUserText: '',
      markers: [],
      lastAssistantText: '',
      quietMs: 60_000,
      ...(this.o.blocker && { blocker: this.o.blocker }),
    };
  }

  async insert(tabId: number, platform: ChatPlatformId, text: string) {
    const t = this.tabs.get(tabId);
    if (t?.assigned || !t) return this.world.insert(tabId, platform, text);
    this.world.calls.push({ op: 'insert', url: t.url, text });
    if ((this.o.failTyping ?? 0) > 0) {
      this.o.failTyping!--;
      t.composer = text.slice(0, 10);
      return { verified: false, method: 'insertText' as const, length: 10, expected: text.length };
    }
    t.composer = text;
    return { verified: true, method: 'insertText' as const, length: text.length, expected: text.length };
  }

  async submit(tabId: number, platform: ChatPlatformId, expected: string) {
    const t = this.tabs.get(tabId);
    if (t?.assigned || !t) return this.world.submit(tabId, platform, expected);
    if (t.composer !== expected) throw new AgentError('INVALID_STATE', 'The message box does not hold the exact prompt; nothing was sent.');
    if ((this.o.sendDisabled ?? 0) > 0) {
      this.o.sendDisabled!--;
      throw new AgentError('TARGET_NOT_INTERACTABLE', 'The Send button is disabled.');
    }
    // ChatGPT gives the new chat its address with the first message.
    const conv = this.world.add(this.o.assign, 'chatgpt', this.o.respond);
    conv.lastChange = this.clock.now();
    if (this.o.unclear) conv.unclearSubmit = true;
    t.assigned = this.o.assign;
    this.world.tabs.set(tabId, conv.url);
    conv.composer = expected;
    return this.world.submit(tabId, platform, expected);
  }

  /** Handoffs typed into new chats (submitted), as the world recorded them. */
  handoffs(): string[] {
    return this.world.calls.filter((c) => c.op === 'submit' && c.text?.includes('coordinator handoff')).map((c) => c.text!);
  }
}

/** The coordinator_ready object the handoff asks for, echoed (optionally naming another project or nonce). */
export function readyFor(handoff: string, over: { project_id?: string; nonce?: string } = {}): string {
  const m = handoff.match(/\{"type":"coordinator_ready"[^\n]*\}/);
  if (!m) return 'I could not find the confirmation format.';
  return 'Taking over.\n```json\n' + JSON.stringify({ ...(JSON.parse(m[0]) as object), ...over }) + '\n```';
}
