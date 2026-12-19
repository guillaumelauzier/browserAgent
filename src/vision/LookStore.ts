import type { PageLook } from './PageVisualizer';

/** The screenshot last shown to the model for a task, as the panel displays it. */
export interface ShownLook {
  taskId: string;
  image: string;
  url: string;
  at: number;
  width: number;
  height: number;
  marked: number;
  maskedFields: number;
  maskedFrames: number;
}

/**
 * Keeps, for the few most recent tasks, the last screenshot that was sent to
 * the model, so the user can see exactly what it judged (M4 phase 4.4).
 * Memory only: screenshots are never written to storage, and they are gone
 * when the service worker restarts.
 */
export class LookStore {
  private readonly looks = new Map<string, ShownLook>();

  constructor(
    private readonly maxTasks = 5,
    private readonly now: () => number = Date.now,
  ) {}

  record(taskId: string, look: PageLook): void {
    this.looks.delete(taskId); // re-insert: Map order is recency
    this.looks.set(taskId, {
      taskId,
      image: look.image,
      url: look.url,
      at: this.now(),
      width: look.width,
      height: look.height,
      marked: look.refs.length,
      maskedFields: look.maskedFields,
      maskedFrames: look.maskedFrames,
    });
    while (this.looks.size > this.maxTasks) this.looks.delete(this.looks.keys().next().value as string);
  }

  get(taskId: string): ShownLook | null {
    return this.looks.get(taskId) ?? null;
  }

  forget(taskId: string): void {
    this.looks.delete(taskId);
  }

  clear(): void {
    this.looks.clear();
  }
}
