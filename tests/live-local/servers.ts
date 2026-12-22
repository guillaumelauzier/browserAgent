import { type ChildProcess, spawn } from 'node:child_process';

/**
 * Starts and stops real local model servers for the opt-in recovery run
 * (#134). Loopback only. The server's log is kept in memory and used only to
 * count requests: it is never written out.
 */

export const OLLAMA = 'http://127.0.0.1:11434';
export const LLAMACPP = 'http://127.0.0.1:8080';

export interface LiveEnv {
  ollamaBin: string;
  model: string;
  llamaBin?: string;
  gguf?: string;
}

/** Why the run is refused, or its settings. */
export function liveEnv(env: NodeJS.ProcessEnv = process.env): LiveEnv | { refused: string } {
  if (env.BIA_LIVE_LOCAL !== '1') return { refused: 'opt-in: set BIA_LIVE_LOCAL=1 (docs/LOCAL-RECOVERY-VALIDATION.md §4)' };
  if (env.CI) return { refused: 'never runs in CI' };
  return {
    ollamaBin: env.OLLAMA_BIN || 'ollama',
    model: env.BIA_LIVE_MODEL || 'qwen3:8b',
    ...(env.LLAMA_SERVER_BIN && { llamaBin: env.LLAMA_SERVER_BIN }),
    ...(env.LLAMA_GGUF && { gguf: env.LLAMA_GGUF }),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function answers(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(2_000) })).ok;
  } catch {
    return false;
  }
}

/** One real server process. Only a process started here is ever stopped. */
export class LocalServer {
  private child?: ChildProcess;
  private lines: string[] = [];

  constructor(
    private readonly bin: string,
    private readonly healthUrl: string,
  ) {}

  async start(args: string[], env: Record<string, string> = {}, readyMs = 60_000): Promise<void> {
    if (await answers(this.healthUrl)) throw new Error(`${this.healthUrl} already answers: stop the server that is running there first`);
    // Its own process group, so model runner children end with it.
    const child = spawn(this.bin, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let failed: Error | undefined;
    child.once('error', (e) => (failed = e));
    const take = (b: Buffer) => this.lines.push(...b.toString('utf8').split('\n').filter(Boolean));
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    this.child = child;
    const until = Date.now() + readyMs;
    while (!(await answers(this.healthUrl))) {
      if (failed) throw failed;
      if (child.exitCode !== null) throw new Error(`${this.bin} exited with code ${child.exitCode}`);
      if (Date.now() > until) throw new Error(`${this.bin} was not ready within ${readyMs} ms`);
      await sleep(100);
    }
  }

  /** Ends the process this object started, abruptly (the server "stops in the middle of a task"). */
  async stop(): Promise<void> {
    const c = this.child;
    delete this.child;
    if (!c?.pid || c.exitCode !== null) return;
    const gone = new Promise<void>((r) => c.once('exit', () => r()));
    try {
      process.kill(-c.pid, 'SIGKILL');
    } catch {
      c.kill('SIGKILL');
    }
    await gone;
  }

  /** Position in the log, for counting what comes after. */
  mark(): number {
    return this.lines.length;
  }

  /** Finished requests in Ollama's access log since `mark`: [status, method, path]. */
  ollamaRequests(mark = 0): { status: number; method: string; path: string }[] {
    return this.lines.slice(mark).flatMap((l) => {
      const m = /^\[GIN\].*?\|\s*(\d{3})\s*\|.*\|\s*([A-Z]+)\s+"([^"]+)"/.exec(l);
      return m ? [{ status: Number(m[1]), method: m[2]!, path: m[3]! }] : [];
    });
  }

  /** Chat requests (native or OpenAI-compatible) since `mark`. */
  chats(mark = 0) {
    return this.ollamaRequests(mark).filter((r) => r.path === '/api/chat' || r.path === '/v1/chat/completions');
  }
}
