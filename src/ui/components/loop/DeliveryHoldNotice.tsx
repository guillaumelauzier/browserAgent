import type { LoopAssignment } from '../../../research/loop/types';
import { Button } from '../primitives';

const TITLE = { blocker: 'Delivery blocker reported', duplicate: 'Duplicate deliverables', incomplete: 'Incomplete research package', misplaced: 'File outside the authorized folder', scope: 'Held by project-scoped verification' } as const;

/**
 * M03: why a delivery waits for the owner, with the exact next step and a
 * "Recheck Drive" button (re-runs the read-only Drive check). Names only,
 * never file or folder IDs. A reconciled file shows who moved it.
 */
export function DeliveryHoldNotice({ a, busy, onRecheck }: { a: Pick<LoopAssignment, 'id' | 'deliveryHold' | 'reconciled'>; busy: boolean; onRecheck?: () => void }) {
  const h = a.deliveryHold;
  if (!h) {
    return a.reconciled ? (
      <div className="muted small" data-testid={`delivery-reconciled-${a.id}`}>
        Reconciled: you moved '{a.reconciled.fileName}' into '{a.reconciled.expectedFolderName}'; it then passed the Drive check.
      </div>
    ) : null;
  }
  return (
    <div className="tl-error" role="alert" data-testid={`delivery-hold-${a.id}`}>
      <strong>{TITLE[h.kind]}.</strong> {h.message}
      <div>{h.instructions}</div>
      {onRecheck && h.kind !== 'blocker' && (
        <div className="row" style={{ marginTop: 4 }}>
          <Button size="sm" disabled={busy} onClick={onRecheck}>
            Recheck Drive
          </Button>
        </div>
      )}
    </div>
  );
}
