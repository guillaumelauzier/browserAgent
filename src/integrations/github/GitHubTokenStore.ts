import { checkEndpoint, readStoredCredential, type BoundCredential } from '../../security/credentials';
import { AgentError } from '../../shared/types/results';
import type { KeyValueArea } from '../../storage/settings/SettingsStore';

const TOKEN = 'github.token';
const PAUSED = 'github.pausedUntil';

/**
 * The owner's GitHub token (#356) in chrome.storage.local, kept like the model
 * provider's API key: bound to one origin and never returned to the panel, not
 * even in part. The time until which GitHub asked us to wait is kept with it,
 * so a restarted worker still waits.
 */
export class GitHubTokenStore {
  private readonly origin: string;

  constructor(
    private readonly area: KeyValueArea,
    apiBase: string,
  ) {
    const checked = checkEndpoint(apiBase);
    if ('error' in checked) throw new Error(checked.error);
    this.origin = checked.origin;
  }

  async get(): Promise<BoundCredential | undefined> {
    const cred = readStoredCredential((await this.area.get(TOKEN))[TOKEN], undefined);
    return cred?.origin === this.origin ? cred : undefined;
  }

  /** Empty removes the token. */
  async set(token: string): Promise<void> {
    const secret = typeof token === 'string' ? token.trim() : '';
    // Classic tokens reach every repository of the account, so they are not taken.
    if (secret && !/^github_pat_[A-Za-z0-9_]{10,300}$/.test(secret)) throw new AgentError('INVALID_ACTION', 'This is not a fine-grained GitHub token. Its text starts with "github_pat_".', false);
    await this.area.set({ [TOKEN]: secret ? ({ secret, origin: this.origin } satisfies BoundCredential) : '' });
  }

  async pausedUntil(): Promise<number> {
    const v = (await this.area.get(PAUSED))[PAUSED];
    return typeof v === 'number' ? v : 0;
  }
  async pauseUntil(until: number): Promise<void> {
    await this.area.set({ [PAUSED]: until });
  }
}
