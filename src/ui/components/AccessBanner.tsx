import { useState } from 'react';
import { hostPermissions } from '../../security/permissions/HostPermissionManager';
import { useBackground } from '../hooks/useBackground';
import { Button } from './primitives';

/** Explains and requests host access for the active tab's site, then for its embedded frames' sites. */
export function AccessBanner() {
  const { activeTab } = useBackground();
  const [denied, setDenied] = useState(false);
  if (!activeTab.tab) return null;
  if (activeTab.restricted) {
    return <div className="banner banner-neutral">Chrome does not allow extensions to automate this page. Switch to a website tab.</div>;
  }
  if (activeTab.hasAccess) return <FrameAccessBanner />;
  if (!activeTab.origin) return null;
  const host = new URL(activeTab.origin).host;
  const ask = async (scope: 'site' | 'all') => {
    const ok = await activeTab.requestAccess(scope);
    setDenied(!ok);
  };
  return (
    <div className="banner banner-warning" data-testid="access-banner">
      <div>
        <strong>Access needed for {host}.</strong> The agent can only read and interact with sites you allow.
        {denied && <div className="muted">Access was not granted.</div>}
      </div>
      <div className="banner-actions">
        <Button variant="primary" size="sm" onClick={() => void ask('site')}>
          Allow on {host}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => void ask('all')}>
          All sites
        </Button>
      </div>
    </div>
  );
}

function hostOfPattern(pattern: string): string {
  return pattern.replace(/^https?:\/\//, '').replace(/\/\*$/, '');
}

/**
 * The page embeds frames from sites the user has not allowed, so the agent
 * could not read them (and screenshots black them out). Each site is granted
 * on its own, from this click; nothing is requested automatically.
 */
function FrameAccessBanner() {
  const { frameAccess, frameAccessGranted } = useBackground();
  const [denied, setDenied] = useState<string | null>(null);
  if (!frameAccess.length) return null;
  const ask = async (pattern: string) => {
    const ok = await hostPermissions().request(pattern).catch(() => false);
    if (ok) frameAccessGranted(pattern);
    setDenied(ok ? null : pattern);
  };
  return (
    <div className="banner banner-neutral" data-testid="frame-access-banner">
      <div>
        <strong>This page embeds content from {frameAccess.map(hostOfPattern).join(', ')}.</strong> The agent cannot read or use it, and
        screenshots black it out, unless you allow that site too.
        {denied && <div className="muted">Access to {hostOfPattern(denied)} was not granted.</div>}
      </div>
      <div className="banner-actions">
        {frameAccess.slice(0, 3).map((p) => (
          <Button key={p} variant="ghost" size="sm" onClick={() => void ask(p)}>
            Allow {hostOfPattern(p)}
          </Button>
        ))}
      </div>
    </div>
  );
}
