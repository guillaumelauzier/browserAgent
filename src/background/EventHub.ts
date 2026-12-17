import type { BackgroundEvent, TimelineEntry } from '../shared/types/messages';
import { LIMITS } from '../shared/constants';

export interface EventSinkPort {
  postMessage(msg: unknown): void;
  onDisconnect: { addListener(cb: () => void): void };
}

/** Fan-out of background events to connected side panels, plus a timeline ring buffer. */
export class EventHub {
  private readonly ports = new Set<EventSinkPort>();
  private readonly timelineBuf: TimelineEntry[] = [];

  attach(port: EventSinkPort): void {
    this.ports.add(port);
    port.onDisconnect.addListener(() => this.ports.delete(port));
  }

  get connected(): number {
    return this.ports.size;
  }

  emit(event: BackgroundEvent): void {
    if (event.type === 'timeline') {
      this.timelineBuf.push(event.entry);
      if (this.timelineBuf.length > LIMITS.timelineMaxEntries) this.timelineBuf.shift();
    }
    for (const p of this.ports) {
      try {
        p.postMessage(event);
      } catch {
        this.ports.delete(p);
      }
    }
  }

  timeline(): TimelineEntry[] {
    return [...this.timelineBuf];
  }
}
