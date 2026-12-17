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
}

export interface Settings {
  executionMode: ExecutionMode;
  domainPolicy: DomainPolicySettings;
  privacy: PrivacySettings;
  /** How long a pending approval waits before it is treated as rejected. */
  approvalTimeoutMs: number;
  /** Default timeout for page actions. */
  defaultActionTimeoutMs: number;
}

export const DEFAULT_SETTINGS: Settings = {
  executionMode: 'supervised',
  domainPolicy: { mode: 'open', allow: [], block: [] },
  privacy: { allowExternalModelText: false, allowExternalModelScreenshots: false },
  approvalTimeoutMs: 5 * 60_000,
  defaultActionTimeoutMs: 15_000,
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
  };
}
