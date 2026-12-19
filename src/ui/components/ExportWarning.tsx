import { useState, type ReactNode } from 'react';
import { Button } from './primitives';

/**
 * Local export warning (#44 G7). Every download of data the extension keeps
 * in this browser goes through a confirmation step that shows this text
 * first. Wording approved by the owner.
 */
export const EXPORT_WARNING = 'This file contains private data stored only in this browser. Anyone with the file can read it. Keep it out of shared folders, email and GitHub.';

/** Where the panel describes local storage (#44 AC1b). */
export const LOCAL_STORAGE_NOTE = 'Stored only in this browser profile. This is not protection against a compromised device: malware, other extensions with broad access or anyone using this Chrome profile can read it.';

/** The confirmation step itself: the warning, then Download or Cancel. */
export function ExportWarning({ onConfirm, onCancel, confirmLabel = 'Download' }: { onConfirm: () => void; onCancel: () => void; confirmLabel?: string }) {
  return (
    <div className="export-warning stack" role="alertdialog" aria-label="Private data export" data-testid="export-warning">
      <div className="small" role="note">
        {EXPORT_WARNING}
      </div>
      <div className="row">
        <Button size="sm" variant="primary" onClick={onConfirm}>
          {confirmLabel}
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/**
 * An export button that asks first: a click shows {@link ExportWarning}, and
 * only Download runs `onExport`. Cancel downloads nothing.
 */
export function ConfirmedExportButton({
  children,
  onExport,
  variant = 'secondary',
  disabled = false,
  'aria-label': ariaLabel,
}: {
  children: ReactNode;
  onExport: () => void;
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  disabled?: boolean;
  'aria-label'?: string;
}) {
  const [asking, setAsking] = useState(false);
  return (
    <>
      <Button size="sm" variant={variant} onClick={() => setAsking(true)} disabled={disabled || asking} {...(ariaLabel && { 'aria-label': ariaLabel })}>
        {children}
      </Button>
      {asking && (
        <ExportWarning
          onConfirm={() => {
            setAsking(false);
            onExport();
          }}
          onCancel={() => setAsking(false)}
        />
      )}
    </>
  );
}
