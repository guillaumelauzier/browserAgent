import { useState } from 'react';
import { useBackground } from '../hooks/useBackground';
import { Button } from './primitives';

/** Explains and requests host access for the active tab's site. */
export function AccessBanner() {
  const { activeTab } = useBackground();
  const [denied, setDenied] = useState(false);
  if (!activeTab.tab) return null;
  if (activeTab.restricted) {
    return <div className="banner banner-neutral">Chrome does not allow extensions to automate this page. Switch to a website tab.</div>;
  }
  if (activeTab.hasAccess || !activeTab.origin) return null;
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
