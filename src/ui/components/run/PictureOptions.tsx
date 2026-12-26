import { useEffect, useState } from 'react';
import { ALL_SITES_PATTERN } from '../../../security/permissions/HostPermissionManager';
import { useBackground } from '../../hooks/useBackground';
import { Button, Field, Input, TextArea, Toggle } from '../primitives';

export interface PictureForm { pictures: boolean; version: string; against: string; hide: string }
export const NO_PICTURES: PictureForm = { pictures: false, version: 'main', against: '', hide: '' };

interface Saved { pictures?: { version: string; against?: string; hide: string[] } }
export const pictureFormOf = (settings: unknown): PictureForm => {
  const p = (settings as Saved | undefined)?.pictures;
  return p ? { pictures: true, version: p.version, against: p.against ?? '', hide: p.hide.join('\n') } : NO_PICTURES;
};
/** Settings of the run; the background checks them. */
export const pictureSettings = (f: PictureForm): Saved => (f.pictures
  ? { pictures: { version: f.version.trim(), ...(f.against.trim() && { against: f.against.trim() }), hide: f.hide.split('\n').map((x) => x.trim()).filter(Boolean) } }
  : {});

/** Pictures in a full UX audit (#350). Off unless the owner turns it on; the plan to approve names it again. */
export function PictureOptions({ value, onChange }: { value: PictureForm; onChange: (patch: Partial<PictureForm>) => void }) {
  const { activeTab } = useBackground();
  /** Chrome gives screenshots only with access to all sites, or after a click on the extension icon. Undefined: not known. */
  const [allSites, setAllSites] = useState<boolean>();
  useEffect(() => {
    if (!value.pictures || typeof chrome === 'undefined' || !chrome.permissions) return;
    void chrome.permissions.contains({ origins: [ALL_SITES_PATTERN] }).then(setAllSites, () => undefined);
  }, [value.pictures]);
  return (
    <>
      <Toggle checked={value.pictures} onChange={(on) => onChange({ pictures: on })} label="Take a picture of each page and compare it with the approved one" description="Pictures stay on this device. Password, payment, e-mail and phone fields are painted black. Other private text is not recognised, so name it below." />
      {value.pictures && (
        <>
          {allSites === false && (
            <div className="row wrap small" role="status">
              <span>Chrome allows pictures only with access to all sites.</span>
              <Button size="sm" onClick={() => void activeTab.requestAccess('all').then(setAllSites)}>Allow access to all sites</Button>
            </div>
          )}
          <div className="grid-2">
            <Field label="Version of the site" hint="A name you choose, for example: main."><Input value={value.version} maxLength={60} onChange={(e) => onChange({ version: e.target.value })} /></Field>
            <Field label="Compare with version" hint="Empty: the same version."><Input value={value.against} maxLength={60} onChange={(e) => onChange({ against: e.target.value })} /></Field>
          </div>
          <Field label="Areas to paint black" hint="One CSS selector per line, for example: #customer-name. A page without one of them gets no picture."><TextArea rows={2} value={value.hide} onChange={(e) => onChange({ hide: e.target.value })} /></Field>
        </>
      )}
    </>
  );
}
