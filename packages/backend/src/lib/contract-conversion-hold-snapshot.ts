import type { StoredInvoice } from './contract-conversion-record.ts';

/** The invoice retrieved after auto_advance was set false. */
export interface HoldReadBack {
  invoiceId: string;
  status: string | null;
  autoAdvance: boolean;
  amountCents: string;
  currency: string;
  dueDate: string | null;
  snapshotDigest: string;
  /** When this read was taken. Older snapshots may omit it. */
  readAt?: string;
  lines: {
    description: string;
    amountCents: string;
    priceId: string | null;
    itemId: string | null;
    periodStart: number | null;
    periodEnd: number | null;
  }[];
}

export function sameHoldEvidence(
  stored: {
    invoiceHeld?: boolean;
    firstInvoice?: StoredInvoice;
    holdSnapshot?: HoldReadBack;
  },
  invoice: StoredInvoice,
  snapshot: HoldReadBack,
): boolean {
  const held = stored.firstInvoice;
  const recorded = stored.holdSnapshot;
  if (stored.invoiceHeld !== true || held?.waitingForRelease !== true || !recorded) return false;
  if (!recorded.snapshotDigest || recorded.snapshotDigest !== snapshot.snapshotDigest) return false;
  return (
    snapshotAgrees(recorded, invoice) &&
    snapshotAgrees(snapshot, invoice) &&
    snapshotAgrees(recorded, held)
  );
}

function snapshotAgrees(snapshot: HoldReadBack, invoice: StoredInvoice): boolean {
  return (
    snapshot.invoiceId === invoice.id &&
    snapshot.amountCents === invoice.amountCents &&
    snapshot.currency === invoice.currency &&
    (snapshot.dueDate ?? null) === (invoice.dueDate ?? null) &&
    snapshot.autoAdvance === false
  );
}
