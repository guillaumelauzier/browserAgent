import { useState } from 'react';
import { useBackground } from '../hooks/useBackground';
import { Card, Toggle } from './primitives';

const E2E = import.meta.env.MODE === 'e2e';

/** Asks Chrome for the optional `notifications` permission. Must run synchronously inside the click. */
function requestNotifications(): Promise<boolean> {
  if (E2E || typeof chrome === 'undefined' || !chrome.permissions) return Promise.resolve(true);
  return chrome.permissions.request({ permissions: ['notifications'] }).catch(() => false);
}

/**
 * Human-verification challenges (#157): what the owner is told when a page
 * shows one. BrowserAgent never solves or interacts with a challenge.
 */
export function HumanVerificationSettings() {
  const { settings, updateSettings } = useBackground();
  const [note, setNote] = useState('');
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
        description="Off: the task waits until you press Continue. A site that asks again soon after a check always waits for you."
      />
      <Toggle
        checked={hv.systemNotification}
        onChange={(v) => {
          if (!v) {
            void updateSettings({ humanVerification: { systemNotification: false } });
            return;
          }
          // Chrome asks for the permission in the click itself; it shows no install-time warning.
          void requestNotifications().then((granted) => {
            setNote(granted ? '' : 'Chrome did not grant notifications; the toolbar badge and this panel still show the alert.');
            if (granted) void updateSettings({ humanVerification: { systemNotification: true } });
          });
        }}
        label="System notification"
        description="A desktop notification naming the site only (no page content). Asks Chrome for the notifications permission."
      />
      <Toggle
        checked={hv.sound}
        onChange={(v) => void updateSettings({ humanVerification: { sound: v } })}
        label="Sound"
        description="The notification plays the system sound. Only with the system notification on."
      />
      {note && <div className="small" role="status">{note}</div>}
    </Card>
  );
}
