/** Browser self-test and diagnostics export contracts (#144), shared by the background worker and the side panel. */
import type { BuildInfo } from '../buildInfo';

export type SelfTestCheckId = 'build' | 'routing' | 'active_tab' | 'restricted' | 'host_permission' | 'content_script' | 'tab_info' | 'title' | 'inspect' | 'visible_text' | 'tab_list' | 'snapshot' | 'provider';

export const SELF_TEST_ORDER: readonly SelfTestCheckId[] = ['build', 'routing', 'active_tab', 'restricted', 'host_permission', 'content_script', 'tab_info', 'title', 'inspect', 'visible_text', 'tab_list', 'snapshot', 'provider'];

export const SELF_TEST_LABEL: Record<SelfTestCheckId, string> = {
  build: 'Build',
  routing: 'Simple reads without the model',
  active_tab: 'Active tab',
  restricted: 'Page can be automated',
  host_permission: 'Site access',
  content_script: 'Content script',
  tab_info: 'Tab title and address',
  title: 'Title: browser and page agree',
  inspect: 'Headings, links and metadata',
  visible_text: 'Visible text',
  tab_list: 'Open tabs',
  snapshot: 'Page snapshot',
  provider: 'Model provider',
};

export interface SelfTestCheck {
  id: SelfTestCheckId;
  ok: boolean;
  /** Not run because an earlier check it depends on failed. */
  skipped?: true;
  /** Error code, or a self-test code such as NO_HOST_PERMISSION, BUILD_MISMATCH, SKIPPED. */
  code?: string;
  /** Short, without page content, URL paths or element references. */
  detail: string;
  ms: number;
}

export interface SelfTestResult {
  /** The background worker's build. */
  build: BuildInfo;
  at: number;
  checks: SelfTestCheck[];
}

export interface DiagnosticsFile {
  /** bia-diagnostics-YYYY-MM-DD.json */
  name: string;
  json: string;
}
