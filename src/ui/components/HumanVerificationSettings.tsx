import { useBackground } from '../hooks/useBackground';
import { Card, Toggle } from './primitives';

/**
 * Human-verification challenges (#157): what the owner is told when a page
 * shows one. BrowserAgent never solves or interacts with a challenge.
 */
export function HumanVerificationSettings() {
  const { settings, updateSettings } = useBackground();
  if (!settings) return null;
  const hv = settings.humanVerification;
  return (
    <Card title="Human verification (CAPTCHA)" className="human-verification-settings">
      <div className="muted small">
        When a page shows a verification check (reCAPTCHA, hCaptcha, Cloudflare Turnstile or a “Just a moment” page), the task on that tab pauses with its progress kept. Nothing is sent to the page, and
        BrowserAgent never interacts with the check: you complete it yourself.
      </div>
      <Toggle checked={hv.focusTab} onChange={(v) => void updateSettings({ humanVerification: { focusTab: v } })} label="Bring the tab to the front" description="Shows the tab and its window when a check appears." />
      <Toggle
        checked={hv.autoResume}
        onChange={(v) => void updateSettings({ humanVerification: { autoResume: v } })}
        label="Continue by itself once the check is gone"
        description="Applies to agent tasks and research loops. Off: they wait until you press Continue or Resume. A site that asks again soon after a check always waits for you."
      />
      <Toggle
        checked={hv.systemNotification}
        onChange={(v) => void updateSettings({ humanVerification: { systemNotification: v } })}
        label="System notification"
        description="A desktop notification naming the site only (no page content)."
      />
      <Toggle
        checked={hv.sound}
        onChange={(v) => void updateSettings({ humanVerification: { sound: v } })}
        label="Sound"
        description="The notification plays the system sound. Only with the system notification on."
      />
    </Card>
  );
}
