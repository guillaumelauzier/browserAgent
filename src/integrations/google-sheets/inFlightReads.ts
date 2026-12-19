/**
 * In-flight deduplication of identical Google reads (#174 Google perf PR-1;
 * #5 item 14).
 *
 * A read that is identical to one still in flight (same method, URL and
 * token, so the same account) waits for that request instead of sending its
 * own. Nothing is cached: the entry is dropped as soon as the request settles,
 * so a read that starts afterwards always goes to Google. Rules:
 *
 * - Only metadata, listing and Sheets reads are shared. File content (Drive
 *   `files/{id}/export` and `alt=media`) is never shared: the verified file's
 *   content is always read by its own request (owner rule). Writes are never
 *   shared, and a write starting makes reads begun before it unshareable with
 *   reads begun after it (a read-back after a write never gets older data).
 * - Every caller gets its own copy of the answer (no shared mutable objects).
 * - An error reaches every caller that shared the request.
 *
 * The map lives in this worker's memory only and is never logged.
 */

/** URLs whose answer is a file's content: never shared. */
export function isContentRead(url: string): boolean {
  try {
    const u = new URL(url);
    return /\/export$/.test(u.pathname) || u.searchParams.get('alt') === 'media';
  } catch {
    return true;
  }
}

interface Flight {
  promise: Promise<unknown>;
  joined: number;
}

export class InFlightReads {
  private readonly flights = new Map<string, Flight>();
  private epoch = 0;

  /** A write is starting: reads begun before it are not shared with reads begun after it. */
  writeStarted(): void {
    this.epoch++;
  }

  /** Take this when the read begins (before any await) and pass it to `run`. */
  get generation(): number {
    return this.epoch;
  }

  /** Reads in flight now (tests). */
  get size(): number {
    return this.flights.size;
  }

  /**
   * Runs `fn`, or joins the identical read in flight. `account` binds the
   * request to who sends it (the token): reads of different accounts never
   * share. `info.shared` is set before waiting when this caller joined, so it
   * is known on error too. `generation`: `this.generation` when the read
   * began, so a read begun after a write never joins one begun before it.
   * Content reads and non-GET requests always run alone.
   */
  async run<T>(method: string, url: string, account: string, fn: () => Promise<T>, info: { shared: boolean } = { shared: false }, generation = this.epoch): Promise<T> {
    if (method !== 'GET' || isContentRead(url)) return fn();
    const key = `${generation}\n${method}\n${url}\n${account}`;
    const f = this.flights.get(key);
    if (f) {
      f.joined++;
      info.shared = true;
      return structuredClone((await f.promise) as T);
    }
    const promise = fn();
    const flight: Flight = { promise, joined: 0 };
    this.flights.set(key, flight);
    const done = () => {
      if (this.flights.get(key) === flight) this.flights.delete(key);
    };
    promise.then(done, done);
    const value = await promise;
    // Callers that joined get copies; the first caller keeps the original only when nobody joined.
    return flight.joined > 0 ? structuredClone(value) : value;
  }
}
