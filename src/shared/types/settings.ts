export type ExecutionMode = 'assisted' | 'supervised' | 'autonomous';

export interface DomainPolicySettings {
  /** 'open': any granted origin is usable; 'allowlist': only domains in `allow`. */
  mode: 'open' | 'allowlist';
  /** Domain patterns: "example.com" (and subdomains) or "*.example.com" (subdomains only). */
  allow: string[];
  /** Always wins over `allow`. */
  block: string[];
}

export interface PrivacySettings {
  /** User consent to send page text/structure to the configured model provider. */
  allowExternalModelText: boolean;
  /** User consent to send screenshots to the configured vision provider. */
  allowExternalModelScreenshots: boolean;
  /**
   * The provider origin screenshot consent was given for (#15). Set by the
   * background when the user turns screenshots on; consent does not carry
   * over to another provider.
   */
  screenshotConsentOrigin?: string;
  /**
   * User consent to read screenshots with the bundled OCR engine on this
   * device (#3), to find text the agent should click. Separate from
   * `allowExternalModelScreenshots`: nothing read by local OCR is sent to a
   * provider or anywhere else. Off unless `true`.
   */
  allowLocalOcr?: boolean;
}

export interface AgentLimits {
  /** Hard cap on browser actions per task. */
  maxActionsPerTask: number;
  /** Model decisions per plan step before asking the user for guidance. */
  maxDecisionsPerStep: number;
  /** Model calls per task (interpret, plan, decide, summarise); the task pauses when reached. */
  maxModelCallsPerTask: number;
  /** Tabs a task may have open at once that it opened itself. */
  maxTabsPerTask: number;
  /** Minutes a task may spend running (time waiting for the user is not counted); the task pauses when reached. */
  maxTaskMinutes: number;
  /**
   * Specialized agent delegation (M10 gate 4, ADR-014). Off unless `enabled`
   * is literally `true`: then a new task is a coordinator that reads and
   * hands page changes to helper tasks. Experimental.
   */
  delegation?: { enabled: boolean };
}

/** Project memory (M9, #10). Off by default: nothing is read from or written to memory. */
export interface MemorySettings {
  /**
   * When on, completed tasks are saved as unverified hypotheses, and records
   * the user verified for the task's site are shown to the model.
   */
  enabled: boolean;
}

export interface Settings {
  executionMode: ExecutionMode;
  domainPolicy: DomainPolicySettings;
  privacy: PrivacySettings;
  /** How long a pending approval waits before it is treated as rejected. */
  approvalTimeoutMs: number;
  /** Default timeout for page actions. */
  defaultActionTimeoutMs: number;
  agent: AgentLimits;
  memory: MemorySettings;
  /** What happens when a page shows a human-verification challenge (#157). */
  humanVerification: HumanVerificationSettings;
}

/**
 * Human-verification challenges (#157). BrowserAgent never solves or
 * interacts with one: it pauses the affected task and tells the owner.
 */
export interface HumanVerificationSettings {
  /** Bring the challenge's tab and window to the front (default on). */
  focusTab: boolean;
  /** A system notification (needs the optional `notifications` permission; default off). */
  systemNotification: boolean;
  /** The system notification plays the system sound (default off; only with systemNotification). */
  sound: boolean;
  /** Continue the task by itself once the challenge is gone (default on). Off: the owner presses Continue. */
  autoResume: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  executionMode: 'supervised',
  domainPolicy: { mode: 'open', allow: [], block: [] },
  privacy: { allowExternalModelText: false, allowExternalModelScreenshots: false, allowLocalOcr: false },
  approvalTimeoutMs: 5 * 60_000,
  defaultActionTimeoutMs: 15_000,
  agent: { maxActionsPerTask: 80, maxDecisionsPerStep: 25, maxModelCallsPerTask: 150, maxTabsPerTask: 5, maxTaskMinutes: 30 },
  memory: { enabled: false },
  humanVerification: { focusTab: true, systemNotification: false, sound: false, autoResume: true },
};

export type SettingsPatch = {
  [K in keyof Settings]?: Settings[K] extends object ? Partial<Settings[K]> : Settings[K];
};

export function mergeSettings(base: Settings, patch: SettingsPatch): Settings {
  return {
    ...base,
    ...(patch.executionMode !== undefined && { executionMode: patch.executionMode }),
    ...(patch.approvalTimeoutMs !== undefined && { approvalTimeoutMs: patch.approvalTimeoutMs }),
    ...(patch.defaultActionTimeoutMs !== undefined && { defaultActionTimeoutMs: patch.defaultActionTimeoutMs }),
    domainPolicy: { ...base.domainPolicy, ...patch.domainPolicy },
    privacy: { ...base.privacy, ...patch.privacy },
    agent: { ...base.agent, ...patch.agent },
    memory: { ...DEFAULT_SETTINGS.memory, ...base.memory, ...patch.memory },
    humanVerification: { ...DEFAULT_SETTINGS.humanVerification, ...base.humanVerification, ...patch.humanVerification },
  };
}
